import {
  classifyRole,
  deviceMonitoringStateKey,
  extractRole,
  MONITORING_EVENTS_QUEUE,
  TELEGRAF_CONFIG_CHANGED_EVENT,
  TELEGRAF_DEVICES_CHANGED_EVENT,
  TELEGRAF_ZONE_CONFIG_KEY,
  telegrafDevicesChangedEventSchema,
  type DeviceMonitoringState,
  type DeviceSnmpCredentials,
} from '@repo/monitoring-common';
import { QueueEvents, type QueueEventsListener } from 'bullmq';
import { z } from 'zod';
import { getBullmqConfig } from '../bullmq/bullmq.config.js';
import { getErrorMessage } from '../common/error-utils.js';
import { loadRedisConfig } from '../common/redis/redis-client/redis.config.js';
import { readAtom } from '../device-record/atom/atom-fetcher.js';
import { logWarning } from '../logger/logger.service.js';
import {
  getCachedDeviceTelemetry,
  iterActiveDeviceIds,
  type ActiveDevicesCache,
} from '../monitoring/common/active-devices.service.js';
import {
  AtomBmcCredentialsLookup,
  resolveDeviceSnmpCredentials,
  StaticBmcCredentialsLookup,
  type BmcCredentialsLookup,
  type DeviceSecretSource,
} from '../monitoring/common/bmc-credentials-lookup.service.js';
import { ZctrlPartitioner, type LeaderServiceProvider } from '../monitoring/common/partitioning.js';
import { buildMonitoringConfig, buildTelegrafManagerPublisherConfig } from '../monitoring/monitoring.config.js';
import { HealthRecordSensorDemotion } from '../monitoring/telegraf/health-sensor-demotion.js';
import { classifyPduVendor } from '../monitoring/telegraf/pdu-snmp-profiles.js';
import type {
  ActiveDevicesPort,
  DeviceMonitoringStatePort,
  InfraTargetsPort,
  PduVendorClassifierPort,
  SensorDemotionPort,
  SnmpCredentialsLookupPort,
  ZctrlPartitionerPort,
  ZoneTelegrafConfigEventsPort,
  ZoneTelegrafConfigPort,
} from '../monitoring/telegraf/telegraf-config-writer.types.js';
import type {
  TelegrafBmcCredentialsLookupLike,
  TelegrafPartitionerLike,
  TelegrafRuntimeConfig,
} from '../monitoring/telegraf/telegraf-runtime.service.js';
import { readTelegrafRuntimeConfigFromEnv } from '../monitoring/telegraf/telegraf-runtime.service.js';
import type { TelegrafModuleOptions } from '../monitoring/telegraf/telegraf.module.js';
import { toBullmqConnection } from './bullmq-factories.js';

import { getDeviceSecretSourceOrThrow } from './device-secret-source-holder.js';

export interface TelegrafCache {
  secretHget(key: string, field: string, jobId?: string): Promise<string | null>;
  get(key: string, jobId?: string): Promise<string | null>;
  set(key: string, value: string, ttl?: number, jobId?: string): Promise<unknown>;
  scan(pattern: string, jobId?: string): Promise<string[]>;
}

export interface TelegrafFactoryOptions {
  cacheProvider?: () => TelegrafCache;
  secretSourceProvider?: () => DeviceSecretSource;
  leaderServiceProvider?: LeaderServiceProvider;
  jobId?: string;
  env?: NodeJS.ProcessEnv;
}

export interface TelegrafFactoryHandle {
  moduleOptions: TelegrafModuleOptions;
  orchestratorRuntime: { start(): Promise<void>; stop(): Promise<void> };
  telegrafEnabled: boolean;
}

class StartOncePartitioner implements ZctrlPartitionerPort, TelegrafPartitionerLike {
  private startPromise: Promise<void> | null = null;

  constructor(private readonly inner: ZctrlPartitioner) {}

  owns(deviceId: string): boolean {
    return this.inner.owns(deviceId);
  }

  async start(): Promise<void> {
    if (this.startPromise === null) {
      this.startPromise = this.inner.start();
    }
    await this.startPromise;
  }

  async stop(): Promise<void> {
    await this.inner.stop();
  }
}

class AtomZoneTelegrafConfigPort implements ZoneTelegrafConfigPort {
  constructor(private readonly cacheGetter: () => TelegrafCache) {}

  async read(jobId: string): Promise<unknown> {
    return readAtom(this.cacheGetter(), TELEGRAF_ZONE_CONFIG_KEY, z.unknown(), { jobId });
  }
}

class CacheDeviceMonitoringStatePort implements DeviceMonitoringStatePort {
  constructor(private readonly cacheGetter: () => TelegrafCache) {}

  async write(deviceId: string, state: DeviceMonitoringState, ttlSeconds: number, jobId: string): Promise<void> {
    await this.cacheGetter().set(deviceMonitoringStateKey(deviceId), JSON.stringify(state), ttlSeconds, jobId);
  }
}

// a publisher tick resolves every stale device, so a hub that is down must not hold each lookup for the
// atom fetcher's five minutes; a healthy hub renders or negative-caches a secret within a second or two
const TELEGRAF_SECRET_TIMEOUT_S = 10;

// a failed read throws, so the resolver retries the device instead of caching it as having none
class SecretSourceSnmpCredentialsLookup implements SnmpCredentialsLookupPort {
  constructor(
    private readonly secretSource: () => DeviceSecretSource,
    private readonly jobId: string,
  ) {}

  get(deviceId: string, telemetry: Record<string, unknown> | null): Promise<DeviceSnmpCredentials | null> {
    // an unanswered render throws like a failed read: null here would be cached as "no credentials"
    return resolveDeviceSnmpCredentials(this.secretSource(), deviceId, telemetry, {
      jobId: this.jobId,
      timeoutS: TELEGRAF_SECRET_TIMEOUT_S,
      onUnanswered: 'throw',
    });
  }
}

interface TelegrafConfigEventsListener extends QueueEventsListener {
  [TELEGRAF_CONFIG_CHANGED_EVENT]: () => void;
  [TELEGRAF_DEVICES_CHANGED_EVENT]: (args: unknown) => void;
}

// each QueueEvents listener reads the queue's event stream independently, so every zone controller
// hears the hub's announcement; it resumes from its last event id after a reconnect.
class QueueEventsZoneTelegrafConfigEvents implements ZoneTelegrafConfigEventsPort {
  private queueEvents: QueueEvents | null = null;

  constructor(private readonly jobId: string) {}

  start(onChange: () => void, onDevicesChanged: (deviceIds: string[]) => void): void {
    this.queueEvents = new QueueEvents(MONITORING_EVENTS_QUEUE, {
      prefix: getBullmqConfig().bullmqPrefix,
      connection: toBullmqConnection(loadRedisConfig()),
    });
    this.queueEvents.on<TelegrafConfigEventsListener>(TELEGRAF_CONFIG_CHANGED_EVENT, onChange);
    this.queueEvents.on<TelegrafConfigEventsListener>(TELEGRAF_DEVICES_CHANGED_EVENT, (args) => {
      const parsed = telegrafDevicesChangedEventSchema.safeParse(args);
      if (parsed.success) onDevicesChanged(parsed.data.device_ids);
      else void logWarning(`ignoring malformed device change event: ${parsed.error.message}`, { jobId: this.jobId });
    });
    this.queueEvents.on('error', (error) => {
      void logWarning(`monitoring events listener error: ${getErrorMessage(error)}`, { jobId: this.jobId });
    });
  }

  async close(): Promise<void> {
    await this.queueEvents?.close();
  }
}

class CachedActiveDevicesPort implements ActiveDevicesPort {
  private deviceIds: string[] = [];
  private scannedAt = 0;
  // a flag rather than a reset timestamp, so a request raised while a scan is running survives that scan
  private rescanRequested = false;

  constructor(private readonly cacheGetter: () => ActiveDevicesCache) {}

  async *iterActiveDeviceIds(jobId: string, rescanMs: number): AsyncGenerator<string, void, void> {
    // an empty result is never cached, so a zone controller still warming up picks devices up next tick
    const requested = this.rescanRequested;
    this.rescanRequested = false;
    if (this.deviceIds.length === 0 || requested || Date.now() - this.scannedAt >= rescanMs) {
      try {
        const scanned: string[] = [];
        for await (const id of iterActiveDeviceIds(this.cacheGetter(), jobId)) scanned.push(id);
        this.deviceIds = scanned;
        this.scannedAt = Date.now();
      } catch (error) {
        this.rescanRequested = requested;
        // the last good list stays and the next tick rescans, so a redis error never unpublishes the zone
        await logWarning(`active device scan failed, keeping ${this.deviceIds.length}: ${getErrorMessage(error)}`, {
          jobId,
        });
      }
    }
    yield* this.deviceIds;
  }

  async getCachedDeviceTelemetry(deviceId: string, jobId: string): Promise<Record<string, unknown> | null> {
    return getCachedDeviceTelemetry(this.cacheGetter(), deviceId, jobId, 'throw');
  }

  // the list stays until the scan succeeds, so a failed rescan still never unpublishes the zone
  rescan(): void {
    this.rescanRequested = true;
  }
}

class EmptyActiveDevicesPort implements ActiveDevicesPort {
  async *iterActiveDeviceIds(): AsyncGenerator<string, void, void> {}

  async getCachedDeviceTelemetry(): Promise<Record<string, unknown> | null> {
    return null;
  }
}

const infraTargetsAdapter: InfraTargetsPort = {
  extractRole: (deviceData) => extractRole(deviceData),
  classifyRole: (role) => classifyRole(role),
};

const pduClassifierAdapter: PduVendorClassifierPort = {
  classifyPduVendor: (deviceData) => classifyPduVendor(deviceData),
};

export function getTelegrafConfig(env: NodeJS.ProcessEnv = process.env): {
  runtimeConfig: TelegrafRuntimeConfig;
  outputPath: string;
} {
  const runtimeConfig = readTelegrafRuntimeConfigFromEnv(env);
  return { runtimeConfig, outputPath: runtimeConfig.outputPath };
}

function buildCredsLookup(
  cacheGetter: (() => TelegrafCache) | undefined,
  secretSourceGetter: () => DeviceSecretSource,
  jobId: string,
): BmcCredentialsLookup & TelegrafBmcCredentialsLookupLike {
  if (cacheGetter === undefined) {
    return new StaticBmcCredentialsLookup({});
  }
  return new AtomBmcCredentialsLookup(secretSourceGetter, cacheGetter, jobId, {
    secretTimeoutS: TELEGRAF_SECRET_TIMEOUT_S,
    onReadError: 'throw',
  });
}

export function buildTelegrafFactory(options: TelegrafFactoryOptions = {}): TelegrafFactoryHandle {
  const env = options.env ?? process.env;
  const monitoringConfig = buildMonitoringConfig(env);
  const { runtimeConfig } = getTelegrafConfig(env);
  const jobId = options.jobId ?? '';

  const leaderServiceProvider: LeaderServiceProvider = options.leaderServiceProvider ?? ((): null => null);

  const partitioner: ZctrlPartitionerPort & TelegrafPartitionerLike = new StartOncePartitioner(
    new ZctrlPartitioner(leaderServiceProvider, jobId),
  );

  const secretSourceGetter = options.secretSourceProvider ?? getDeviceSecretSourceOrThrow;
  const credsLookup = buildCredsLookup(options.cacheProvider, secretSourceGetter, jobId);

  const activeDevices: ActiveDevicesPort = options.cacheProvider
    ? new CachedActiveDevicesPort(options.cacheProvider)
    : new EmptyActiveDevicesPort();

  const cacheProvider = options.cacheProvider;
  const sensorDemotion: SensorDemotionPort | undefined = cacheProvider
    ? new HealthRecordSensorDemotion({ get: (key, j) => cacheProvider().get(key, j) }, jobId)
    : undefined;

  const moduleOptions: TelegrafModuleOptions = {
    partitioner,
    credsLookup,
    activeDevices,
    infraTargets: infraTargetsAdapter,
    pduClassifier: pduClassifierAdapter,
    sensorDemotion,
    zoneConfig: cacheProvider ? new AtomZoneTelegrafConfigPort(cacheProvider) : undefined,
    zoneConfigEvents: cacheProvider ? new QueueEventsZoneTelegrafConfigEvents(jobId) : undefined,
    deviceStates: cacheProvider ? new CacheDeviceMonitoringStatePort(cacheProvider) : undefined,
    snmpCreds: cacheProvider ? new SecretSourceSnmpCredentialsLookup(secretSourceGetter, jobId) : undefined,
    pduSnmpCommunity: env.PDU_SNMP_COMMUNITY?.trim() || null,
    runtimeConfig,
    publisherConfig: buildTelegrafManagerPublisherConfig(env),
    jobId,
  };

  const orchestratorRuntime = createOrchestratorBarrier();

  return {
    moduleOptions,
    orchestratorRuntime,
    telegrafEnabled: monitoringConfig.telegrafEnabled,
  };
}

function createOrchestratorBarrier(): { start(): Promise<void>; stop(): Promise<void> } {
  let resolveBarrier: (() => void) | null = null;
  const barrier = new Promise<void>((resolve) => {
    resolveBarrier = resolve;
  });
  let stopped = false;

  return {
    start: async (): Promise<void> => {
      if (stopped) return;
      await barrier;
    },
    stop: async (): Promise<void> => {
      if (stopped) return;
      stopped = true;
      resolveBarrier?.();
    },
  };
}
