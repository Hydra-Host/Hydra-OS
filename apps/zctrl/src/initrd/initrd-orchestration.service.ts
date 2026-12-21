import { access, stat } from 'node:fs/promises';
import { basename } from 'node:path';

import { Inject, Injectable } from '@nestjs/common';

import { getAgentAuthConfig } from '../auth/agent-auth.config.js';
import { AgentTokenService } from '../auth/agent-token.service.js';
import { RedisService } from '../common/redis/redis.service.js';
import type { EnqueueRenderRequest } from '../device-record/atom/atom-fetcher.js';
import { getAtom, readAtom } from '../device-record/atom/atom-fetcher.js';
import type { DeviceRecord } from '../device-record/device-record.schema.js';
import {
  DEVICE_RECORD_RENDER_ENQUEUER,
  DeviceRecordService,
  isResolveOutcome,
} from '../device-record/device-record.service.js';
import type { TokenBearingDecision } from '../device-record/token-bearing-guard.js';
import { createTokenBearingGuard, type TokenBearingGuard } from '../device-record/token-bearing-wiring.js';
import type { AtomFetcherLike, GetAtomParams } from '../devices/device.service.js';
import { createDeviceService } from '../devices/device.service.js';
import { getLeaderConfig } from '../leader-election/leader-election.config.js';
import { fetchLiveNetplanForInitrd } from '../zctrl-network/initrd-netplan.js';
import { NetplanAtomService } from '../zctrl-network/netplan-atom.service.js';
import { ZctrlIpResolutionService } from '../zctrl-network/zctrl-ip-resolution.service.js';
import {
  getAllZctrlHostnames,
  getZctrlHostsEntriesForClient,
  getZctrlRegistrySnapshot,
} from '../zctrl-network/zctrl-registry-reader.js';

import { agentBootstrapAppendix } from './agent-bootstrap-appendix.js';
import { createHydraOsDiscoveryInitrdService } from './hydraos-discovery-initrd.service.js';
import {
  type AgentBootstrapGrant,
  createInitrdServingService,
  type DeviceInitrdBuild,
  parseBuildName,
} from './initrd-serving.service.js';

export interface InitrdServingLike {
  findInitrdFile(buildName?: string | null): Promise<string | null>;
  buildDeviceInitrdOnDemand(buildName: string, clientIp?: string): Promise<DeviceInitrdBuild>;
  scheduleDelayedCleanup(path: string, delay?: number): NodeJS.Timeout;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export const STANDARD_INITRD_TYPES = ['brokkr-live.img', 'bridge-agent.img'];

export interface ResolvedInitrdDownload {
  initrdFile: string | null;
  scheduleCleanup: boolean;
  // per-device builds embed live secrets (agent token, phone-home creds, SSH keys) and must be served uncacheable
  secretBearing: boolean;
}

export interface ResolvedInitrdByPath extends ResolvedInitrdDownload {
  invalidBuildName: boolean;
  // newc archive carrying a fresh single-use bootstrap token, served after the token-less image bytes
  appendix: Buffer | null;
}

@Injectable()
export class InitrdOrchestrationService {
  private readonly tokenGuard: TokenBearingGuard;

  constructor(
    private readonly redis: RedisService,
    private readonly deviceRecord: DeviceRecordService,
    private readonly netplanAtom: NetplanAtomService,
    private readonly zctrlIpResolver: ZctrlIpResolutionService,
    private readonly agentTokens: AgentTokenService,
    @Inject(DEVICE_RECORD_RENDER_ENQUEUER)
    private readonly renderEnqueuer: EnqueueRenderRequest,
  ) {
    this.tokenGuard = createTokenBearingGuard(redis, deviceRecord, netplanAtom);
  }

  async resolveDefaultDownload(jobId: string, buildName: string | null): Promise<ResolvedInitrdDownload> {
    // C2: per-device images go only through resolveDownloadByPath, which binds them to the client; iPXE never asks here.
    if (buildName?.startsWith('brokkr-discovery-')) {
      return { initrdFile: null, scheduleCleanup: false, secretBearing: false };
    }
    const service = await this.createServingService(jobId);
    const file = await service.findInitrdFile(buildName);
    const exists = file !== null && (await pathExists(file));
    return { initrdFile: exists ? file : null, scheduleCleanup: false, secretBearing: false };
  }

  async resolveDownloadByPath(
    jobId: string,
    buildName: string,
    clientIp: string,
    method = 'GET',
  ): Promise<ResolvedInitrdByPath> {
    if (basename(buildName) !== buildName) {
      return { initrdFile: null, scheduleCleanup: false, secretBearing: false, invalidBuildName: true, appendix: null };
    }
    const isInventoryInitrd = buildName.startsWith('brokkr-discovery-') && buildName.endsWith('.img');
    if (!(STANDARD_INITRD_TYPES.includes(buildName) || isInventoryInitrd)) {
      return { initrdFile: null, scheduleCleanup: false, secretBearing: false, invalidBuildName: true, appendix: null };
    }

    const service = await this.createServingService(jobId);
    let grant: AgentBootstrapGrant | null = null;
    const decision = isInventoryInitrd ? await this.decide(buildName, clientIp, jobId) : null;
    if (isInventoryInitrd) {
      if (decision?.serve !== true) {
        return {
          initrdFile: null,
          scheduleCleanup: false,
          secretBearing: false,
          invalidBuildName: false,
          appendix: null,
        };
      }
      const build = await service.buildDeviceInitrdOnDemand(buildName, clientIp);
      // A bootstrap-mode image carries no credential of its own, so a stale file without a fresh grant cannot boot.
      if (!build.ready && getAgentAuthConfig().bootstrapEnabled) {
        return {
          initrdFile: null,
          scheduleCleanup: false,
          secretBearing: false,
          invalidBuildName: false,
          appendix: null,
        };
      }
      grant = build.grant;
    }

    const file = await service.findInitrdFile(buildName);
    let appendix: Buffer | null = null;
    if (file !== null && isInventoryInitrd) {
      service.scheduleDelayedCleanup(file);
      // HEAD only sizes the image, so it must not mint a token or supersede one already handed out.
      if (grant !== null && method !== 'HEAD' && decision?.serve === true && decision.grants === grant.grants) {
        const minted = await this.agentTokens.mintBootstrap(
          grant.grants,
          grant.subjectId,
          { peerIp: clientIp, planId: decision.planId },
          jobId,
        );
        appendix = agentBootstrapAppendix((await stat(file)).size, minted.token);
      }
    }
    const perDevice = isInventoryInitrd;
    return {
      initrdFile: file,
      scheduleCleanup: perDevice,
      secretBearing: perDevice,
      invalidBuildName: false,
      appendix,
    };
  }

  private decide(buildName: string, clientIp: string, jobId: string): Promise<TokenBearingDecision> {
    const parsed = parseBuildName(buildName);
    return this.tokenGuard(
      {
        route: 'initrd',
        clientIp,
        deviceId: parsed?.deviceId ?? null,
        mac: parsed?.discoveryMac ?? null,
        subject: parsed === null ? 'unparseable-build-name' : buildName,
      },
      jobId,
    );
  }

  private atomFetcher(): AtomFetcherLike {
    return {
      getAtom: <T>(params: GetAtomParams<T>) =>
        getAtom({
          cache: this.redis,
          enqueueRenderRequest: this.renderEnqueuer,
          zctrlId: getLeaderConfig().instanceId,
          domain: params.domain,
          entityId: params.entityId,
          atomKey: params.atomKey,
          valueSchema: params.valueSchema,
          jobId: params.jobId,
        }),
      readAtom: (key, valueSchema, jobId) => readAtom(this.redis, key, valueSchema, { jobId }),
    };
  }

  async createServingService(jobId: string): Promise<InitrdServingLike> {
    const agentBootstrap = getAgentAuthConfig().bootstrapEnabled;
    return createInitrdServingService(jobId, {
      cache: this.redis,
      agentBootstrap,
      resolveDeviceRecordByMac: async (mac, resolveJobId): Promise<DeviceRecord | null> => {
        const result = await this.deviceRecord.resolveDevice({ mac }, { jobId: resolveJobId });
        return isResolveOutcome(result) ? null : result;
      },
      getDeviceById: async (deviceId, deviceJobId) => {
        const deviceService = await createDeviceService(deviceJobId, {
          cache: this.redis,
          atomFetcher: this.atomFetcher(),
          getLiveNetplan: (id, netplanJobId) => this.netplanAtom.getLiveNetplan(id, { jobId: netplanJobId }),
        });
        const fetched = await deviceService.getDeviceById(deviceId);
        return Object.keys(fetched).length === 0 ? null : fetched;
      },
      buildHydraOsDiscoveryInitrd: async (buildJobId, deviceId, deviceData, outputName, clientIp, rescueKeys) => {
        const buildService = await createHydraOsDiscoveryInitrdService(buildJobId, {
          fetchLiveNetplanForInitrd: (id, netplanJobId) =>
            fetchLiveNetplanForInitrd(this.netplanAtom, id, { jobId: netplanJobId }),
          createZctrlIpResolutionService: async () => this.zctrlIpResolver,
          getZctrlHostsEntriesForClient: (clientIp2, registryJobId, fallbackAddr) =>
            getZctrlHostsEntriesForClient(this.redis, clientIp2, { jobId: registryJobId, fallbackAddr }),
          getAllZctrlHostnames: (registryJobId) => getAllZctrlHostnames(this.redis, { jobId: registryJobId }),
          getZctrlRegistrySnapshot: (registryJobId) => getZctrlRegistrySnapshot(this.redis, { jobId: registryJobId }),
          agentTokens: this.agentTokens,
          agentBootstrap,
        });
        await buildService.buildHydraOsDiscoveryInitrd(
          buildJobId,
          deviceId,
          deviceData,
          outputName,
          clientIp,
          rescueKeys,
        );
      },
    });
  }
}
