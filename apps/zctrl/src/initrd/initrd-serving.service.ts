import { isLiveOsSlug } from '@repo/utils';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { getErrorMessage } from '../common/error-utils';

import type { RenewableKind } from '../auth/agent-token.service.js';
import { loadRedisConfig, ttlOrNone } from '../common/redis/redis-client/index.js';
import { NIL_DEVICE_ID } from '../common/redis/redis-keys.js';
import type { DeviceRecord } from '../device-record/device-record.schema.js';
import { isPlaceholder } from '../device-record/device-record.schema.js';
import { getSyncConfig } from '../sync/sync.config.js';
import { discoveryPending, rescueSshPubKeys } from '../wire/index.js';
import { getInitrdConfig } from './initrd.config.js';

import { getLogger } from '../logger/logger.service';

const logDebug = (msg: string, ctx?: unknown): void => void getLogger().debug(msg, ctx);
const logInfo = (msg: string, ctx?: unknown): void => void getLogger().info(msg, ctx);
const logWarning = (msg: string, ctx?: unknown): void => void getLogger().warning(msg, ctx);
const logError = (msg: string, ctx?: unknown): void => void getLogger().error(msg, ctx);

const cleanupTimers = new Set<NodeJS.Timeout>();

// critical section can run ~600s (atom fetch + cpio build); TTL must exceed that or the lock expires mid-build and admits a duplicate builder. Waiters share the budget.
const BUILD_LOCK_TTL_S = 660;
const BUILD_LOCK_WAIT_POLL_S = 3;

function initrdTtl(): number | undefined {
  const cfg = loadRedisConfig();
  return ttlOrNone(cfg.ttls.deviceInitrd);
}

function shortDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

export interface ParsedBuildName {
  initrdType: string;
  deviceId: string | null;
  discoveryMac: string | null;
}

export function isUuid(value: string): boolean {
  let hex = value.replace(/urn:/g, '').replace(/uuid:/g, '');
  hex = hex.replace(/^[{}]+|[{}]+$/g, '').replace(/-/g, '');
  if (hex.length !== 32) return false;
  return /^[\da-fA-F]{32}$/.test(hex);
}

export function parseBuildName(buildName: string): ParsedBuildName | null {
  if (buildName.startsWith('brokkr-discovery-') && buildName.endsWith('.img')) {
    const rest = buildName.slice('brokkr-discovery-'.length, -'.img'.length);
    if (rest.startsWith('mac-')) {
      const macCompact = rest.slice('mac-'.length).toLowerCase();
      if (macCompact.length !== 12 || ![...macCompact].every((c) => '0123456789abcdef'.includes(c))) {
        return null;
      }
      const pairs: string[] = [];
      for (let i = 0; i < 12; i += 2) {
        pairs.push(macCompact.slice(i, i + 2));
      }
      return { initrdType: 'brokkr-discovery', deviceId: null, discoveryMac: pairs.join(':') };
    }
    if (isUuid(rest)) {
      return { initrdType: 'brokkr-discovery', deviceId: rest, discoveryMac: null };
    }
    return null;
  }
  return null;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function resolveWithinBuildsDir(buildsDir: string, fileName: string): Promise<string | null> {
  if (basename(fileName) !== fileName) {
    return null;
  }
  const lexicalCandidate = join(buildsDir, fileName);
  const jailDir = await realpath(resolve(buildsDir)).catch(() => resolve(buildsDir));
  let realCandidate: string;
  try {
    realCandidate = await realpath(lexicalCandidate);
  } catch {
    return null;
  }
  if (realCandidate !== jailDir && !realCandidate.startsWith(`${jailDir}${sep}`)) {
    return null;
  }
  return lexicalCandidate;
}

export interface InitrdServingCache {
  get(key: string, jobId?: string): Promise<string | null>;
  set(key: string, value: string, ttl?: number, jobId?: string): Promise<unknown>;
  hgetall(key: string, jobId?: string): Promise<Record<string, string>>;
  acquireLock(lockKey: string, timeout?: number, jobId?: string): Promise<string | null>;
  releaseLock(lockKey: string, token: string, jobId?: string): Promise<boolean>;
  waitForLockRelease(lockKey: string, timeout?: number, pollIntervalS?: number, jobId?: string): Promise<boolean>;
}

export interface AgentBootstrapGrant {
  grants: RenewableKind;
  subjectId: string;
}

// ready=false means no image for this request: the caller must not serve a file left by an earlier build.
export type DeviceInitrdBuild = { ready: false; grant: null } | { ready: true; grant: AgentBootstrapGrant | null };

const NOT_READY: DeviceInitrdBuild = { ready: false, grant: null };

export interface InitrdServingDeps {
  cache: InitrdServingCache;
  agentBootstrap?: boolean;
  resolveDeviceRecordByMac(mac: string, jobId: string): Promise<DeviceRecord | null>;
  getDeviceById(deviceId: string, jobId: string): Promise<Record<string, unknown> | null>;
  buildHydraOsDiscoveryInitrd(
    jobId: string,
    deviceId: string,
    deviceData: Record<string, unknown>,
    outputName: string,
    clientIp: string,
    rescueKeys: string | null,
  ): Promise<void>;
}

export class InitrdServingService {
  private readonly jobId: string;
  private readonly deps: InitrdServingDeps;

  constructor(jobId: string, deps: InitrdServingDeps) {
    this.jobId = jobId;
    this.deps = deps;
  }

  async getBuildsDir(): Promise<string> {
    return getInitrdConfig().initrdBuildsDir;
  }

  async findInitrdFile(buildName: string | null = null): Promise<string | null> {
    const buildsDir = await this.getBuildsDir();

    if (buildName) {
      if (buildName.endsWith('.img')) {
        if (buildName.startsWith('brokkr-discovery-') || ['brokkr-live.img', 'bridge-agent.img'].includes(buildName)) {
          return resolveWithinBuildsDir(buildsDir, buildName);
        }
      } else if (['brokkr-live', 'bridge-agent'].includes(buildName)) {
        return resolveWithinBuildsDir(buildsDir, `${buildName}.img`);
      }
    } else {
      return resolveWithinBuildsDir(buildsDir, 'brokkr-live.img');
    }

    return null;
  }

  private async resolvePlaceholderFacts(discoveryMac: string): Promise<Record<string, unknown> | null> {
    const record = await this.deps.resolveDeviceRecordByMac(discoveryMac, this.jobId);
    if (record !== null && isPlaceholder(record)) {
      logInfo(`Sourcing discovery facts from placeholder device_record atom for mac=${discoveryMac}`, {
        jobId: this.jobId,
      });
      return { ...record };
    }
    return null;
  }

  private async resolvePendingFacts(
    discoveryMac: string,
    identityLog: string,
  ): Promise<Record<string, unknown> | null> {
    const pendingKey = discoveryPending(discoveryMac);
    const pending = await this.deps.cache.hgetall(pendingKey, this.jobId);
    if (Object.keys(pending).length === 0) {
      logWarning(`No placeholder record or discovery facts for ${pendingKey}; cannot build initrd for ${identityLog}`, {
        jobId: this.jobId,
      });
      return null;
    }
    return { ...pending };
  }

  // On ready, grant is the bootstrap grant to append to this download, or null when the image needs none.
  async buildDeviceInitrdOnDemand(buildName: string, clientIp = ''): Promise<DeviceInitrdBuild> {
    const cache = this.deps.cache;

    const parsed = parseBuildName(buildName);
    if (parsed === null) {
      logWarning(`Cannot parse build name: ${buildName}`, { jobId: this.jobId });
      return NOT_READY;
    }

    if (parsed.discoveryMac === null && parsed.deviceId === NIL_DEVICE_ID) {
      logWarning(
        `Discovery build requested for the NIL device id (${NIL_DEVICE_ID}); no record and no MAC to ` +
          'mint against — bounded give-up, no initrd built',
        { jobId: this.jobId },
      );
      return NOT_READY;
    }

    const initrdType = parsed.initrdType;

    // a cached layer built against one live OS version must not be served after the version moves
    const discoveryVersion = getSyncConfig().brokkrLiveVersion;
    let cacheKey: string;
    let lockKey: string;
    let identityLog: string;
    if (parsed.discoveryMac !== null) {
      cacheKey = `discovery:${parsed.discoveryMac}:initrd:${initrdType}:${discoveryVersion}`;
      lockKey = `discovery:${parsed.discoveryMac}:initrd:${initrdType}:build`;
      identityLog = `mac=${parsed.discoveryMac}`;
    } else {
      cacheKey = `device:${parsed.deviceId}:initrd:${initrdType}:${discoveryVersion}`;
      lockKey = `device:${parsed.deviceId}:initrd:${initrdType}:build`;
      identityLog = `device_id=${parsed.deviceId}`;
    }

    let deviceRecord: Record<string, unknown> | null = null;
    if (initrdType === 'brokkr-discovery' && parsed.deviceId !== null) {
      try {
        deviceRecord = await this.deps.getDeviceById(parsed.deviceId, this.jobId);
      } catch (e) {
        logWarning(`Device record read failed for ${identityLog}: ${getErrorMessage(e)}`, { jobId: this.jobId });
      }
    }

    // the image embeds the live netplan, which the hub can change at any time
    const netplan = deviceRecord?.['netplan'];
    if (typeof netplan === 'string' && netplan !== '') {
      cacheKey = `${cacheKey}:netplan-${shortDigest(netplan)}`;
    }

    // the deployment's rescue keys ride the device's own live OS; their digest keeps that image apart in the cache
    let rescueKeys: string | null = null;
    // lifecycle boots share this image and the hub's deletes are best-effort under a 24 h TTL, so gate on a live-os rescue
    if (parsed.deviceId !== null && isLiveOsSlug(deviceRecord?.['rescue_os'])) {
      try {
        rescueKeys = await cache.get(rescueSshPubKeys(parsed.deviceId), this.jobId);
      } catch (e) {
        logWarning(
          `Rescue key read failed for ${identityLog}; building without deployment keys: ${getErrorMessage(e)}`,
          { jobId: this.jobId },
        );
      }
    }
    if (rescueKeys !== null) {
      cacheKey = `${cacheKey}:rescue-${shortDigest(rescueKeys)}`;
    }

    let grant: AgentBootstrapGrant | null = null;
    if (this.deps.agentBootstrap === true && rescueKeys === null) {
      if (parsed.discoveryMac !== null) {
        grant = { grants: 'discovery', subjectId: parsed.discoveryMac };
      } else if (parsed.deviceId !== null) {
        grant = { grants: 'device', subjectId: parsed.deviceId };
      }
      cacheKey = `${cacheKey}:bootstrap`;
    }

    const buildsDir = await this.getBuildsDir();
    const outputFile = join(buildsDir, buildName);

    try {
      const cachedB64 = await cache.get(cacheKey, this.jobId);
      if (cachedB64) {
        logInfo(`Serving cached ${initrdType} initrd for ${identityLog}`, { jobId: this.jobId });
        await mkdir(dirname(outputFile), { recursive: true });
        await writeFile(outputFile, Buffer.from(cachedB64, 'base64'));
        return { ready: true, grant };
      }
    } catch (e) {
      logDebug(`Cache read failed for initrd: ${getErrorMessage(e)}`, { jobId: this.jobId });
    }

    let token = await cache.acquireLock(lockKey, BUILD_LOCK_TTL_S, this.jobId);

    if (!token) {
      logInfo(`Initrd build lock held for ${buildName} - waiting`, { jobId: this.jobId });
      await cache.waitForLockRelease(lockKey, BUILD_LOCK_TTL_S, BUILD_LOCK_WAIT_POLL_S, this.jobId);

      try {
        const cachedB64 = await cache.get(cacheKey, this.jobId);
        if (cachedB64) {
          logInfo(`Serving cached ${initrdType} initrd for ${identityLog} (built by other instance)`, {
            jobId: this.jobId,
          });
          await mkdir(dirname(outputFile), { recursive: true });
          await writeFile(outputFile, Buffer.from(cachedB64, 'base64'));
          return { ready: true, grant };
        }
      } catch (e) {
        logDebug(`Cache read after lock release failed: ${getErrorMessage(e)}`, { jobId: this.jobId });
      }

      logInfo(`No cached initrd after lock release for ${buildName}, attempting own build`, { jobId: this.jobId });
      token = await cache.acquireLock(lockKey, BUILD_LOCK_TTL_S, this.jobId);
      if (!token) {
        logWarning(`Could not acquire initrd build lock for ${buildName} after wait`, { jobId: this.jobId });
        return NOT_READY;
      }
    }

    try {
      logInfo(`Building ${initrdType} initrd on-demand for ${identityLog}`, { jobId: this.jobId });

      let deviceId: string;
      let deviceData: Record<string, unknown>;

      if (parsed.discoveryMac !== null) {
        let facts = await this.resolvePlaceholderFacts(parsed.discoveryMac);
        if (facts === null) {
          facts = await this.resolvePendingFacts(parsed.discoveryMac, identityLog);
        }
        if (facts === null) {
          return NOT_READY;
        }
        deviceData = facts;
        deviceData['id'] = NIL_DEVICE_ID;
        deviceData['mac'] = parsed.discoveryMac;
        deviceId = NIL_DEVICE_ID;
      } else {
        if (parsed.deviceId === null) {
          throw new Error('brokkr-discovery build requires a device_id or discovery mac');
        }
        deviceId = parsed.deviceId;

        if (!deviceRecord) {
          logWarning(`No device data found for device ${deviceId}`, { jobId: this.jobId });
          return NOT_READY;
        }
        deviceData = deviceRecord;
      }

      await this.deps.buildHydraOsDiscoveryInitrd(this.jobId, deviceId, deviceData, buildName, clientIp, rescueKeys);

      const built = await pathExists(outputFile);
      if (built) {
        try {
          const imageBytes = await readFile(outputFile);
          const imageB64 = imageBytes.toString('base64');
          await cache.set(cacheKey, imageB64, initrdTtl(), this.jobId);
          const sizeKb = imageBytes.length / 1024;
          logInfo(`Cached ${initrdType} initrd for device ${deviceId} (${sizeKb.toFixed(1)}KB)`, { jobId: this.jobId });
        } catch (e) {
          logWarning(`Failed to cache initrd image: ${getErrorMessage(e)}`, { jobId: this.jobId });
        }
      }

      logInfo(`Successfully built ${initrdType} initrd for device ${deviceId}`, { jobId: this.jobId });
      return built ? { ready: true, grant } : NOT_READY;
    } catch (e) {
      logError(`Failed to build device initrd on-demand: ${getErrorMessage(e)}`, { jobId: this.jobId });
      return NOT_READY;
    } finally {
      if (token) {
        await cache.releaseLock(lockKey, token, this.jobId);
      }
    }
  }

  scheduleDelayedCleanup(path: string, delay = 60): NodeJS.Timeout {
    const timer = setTimeout(() => {
      cleanupTimers.delete(timer);
      void unlink(path).catch(() => undefined);
    }, delay * 1000);
    timer.unref();
    cleanupTimers.add(timer);
    return timer;
  }
}

export async function createInitrdServingService(
  jobId: string,
  deps: InitrdServingDeps,
): Promise<InitrdServingService> {
  return new InitrdServingService(jobId, deps);
}
