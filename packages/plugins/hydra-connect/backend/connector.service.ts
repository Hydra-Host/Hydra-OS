import {
  PLUGIN_ENABLED_IDS,
  PLUGIN_REDIS_CLIENT,
  type PluginEnabledIds,
  type PluginRedisClient,
} from '@hydrahost/plugin-sdk';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import {
  HeartbeatResponseSchema,
  RegisterInstanceResponseSchema,
  type HeartbeatBody,
} from '@repo/hydra-connect-client';
import { getErrorMessage, sleep } from '@repo/utils';

import { pluginManifest } from '../manifest';
import type { HydraConnectConfig } from '../schemas';
import { HYDRA_CONNECT_CONFIG } from './config.token';
import { ConnectClient, type ConnectReply } from './connect.client';
import {
  hydraosVersion,
  isSimulation,
  REGISTER_BACKOFF_BASE_MS,
  REGISTER_BACKOFF_MAX_MS,
  REGISTER_LOCK_KEY,
  REGISTER_LOCK_TTL_SECONDS,
} from './connector.constants';
import { InstanceRepository, type InstanceRow, type InstanceStore } from './instance.repository';

// No plugin may import @hydrahost/plugins-config (it depends on every plugin), so other plugins' versions are unknown.
const UNKNOWN_PLUGIN_VERSION = 'unknown';

/** Registers and heartbeats. Every failure is logged and retried later, never thrown into boot or a request. */
@Injectable()
export class ConnectorService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(ConnectorService.name);
  private registering = false;
  private readonly shutdown = new AbortController();

  constructor(
    @Inject(HYDRA_CONNECT_CONFIG) private readonly config: HydraConnectConfig,
    private readonly client: ConnectClient,
    @Inject(InstanceRepository) private readonly instances: InstanceStore,
    @Inject(PLUGIN_REDIS_CLIENT) private readonly redis: PluginRedisClient,
    @Inject(PLUGIN_ENABLED_IDS) private readonly enabledPlugins: PluginEnabledIds,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.enabled) {
      this.logger.log('Hydra Connect usage reporting is off (HYDRA_CONNECT_ENABLED=false)');
      return;
    }
    this.logger.log(
      `Hydra Connect: sending anonymous usage events to ${this.config.url}; HYDRA_CONNECT_ENABLED=false turns this off`,
    );
    this.startRegistration();
  }

  onApplicationShutdown(): void {
    this.shutdown.abort();
  }

  private get stopped(): boolean {
    return this.shutdown.signal.aborted;
  }

  /** Registers in the background, retrying with exponential backoff until it succeeds or the app stops. */
  startRegistration(): void {
    if (this.registering || this.stopped || !this.config.enabled) return;
    this.registering = true;
    void this.registerWithBackoff().finally(() => {
      this.registering = false;
    });
  }

  private async registerWithBackoff(): Promise<void> {
    for (let attempt = 0; !this.stopped; attempt++) {
      try {
        if (await this.ensureRegistered()) return;
      } catch (error) {
        this.logger.warn(`Hydra Connect registration failed: ${getErrorMessage(error)}`);
      }
      await sleep(
        Math.min(REGISTER_BACKOFF_BASE_MS * 2 ** attempt, REGISTER_BACKOFF_MAX_MS),
        this.shutdown.signal,
      ).catch(() => undefined);
    }
  }

  /** One attempt. Null when another replica holds the lock or Hydra Connect refused; the caller retries. */
  async ensureRegistered(): Promise<InstanceRow | null> {
    const existing = await this.instances.find();
    if (existing) return existing;

    if (!(await this.redis.setIfAbsent(REGISTER_LOCK_KEY, '1', REGISTER_LOCK_TTL_SECONDS))) return null;
    try {
      // The replica that held the lock before us may have just registered.
      const raced = await this.instances.find();
      if (raced) return raced;

      const reply = await this.client.post('/instances/register', { hydraosVersion: hydraosVersion() });
      if (reply.status !== 201) {
        this.logger.warn(`Hydra Connect register returned HTTP ${reply.status}; retrying`);
        return null;
      }
      const { instanceId, apiKey } = RegisterInstanceResponseSchema.parse(reply.body);
      const instance = (await this.instances.insert(instanceId, apiKey)) ?? (await this.instances.find());
      this.logger.log(`Registered with Hydra Connect as ${instanceId}`);
      return instance;
    } finally {
      await this.redis.del(REGISTER_LOCK_KEY).catch(() => {});
    }
  }

  /** Run once a minute across all replicas by HeartbeatCron. */
  async heartbeat(): Promise<void> {
    if (!this.config.enabled) return;
    const instance = await this.instances.find();
    if (!instance) {
      this.startRegistration();
      return;
    }

    let reply: ConnectReply;
    try {
      reply = await this.client.post('/instances/heartbeat', this.buildHeartbeat(), instance.apiKey);
    } catch (error) {
      this.logger.warn(`Hydra Connect heartbeat failed: ${getErrorMessage(error)}`);
      return;
    }

    if (reply.status === 401) {
      this.logger.warn(`Hydra Connect no longer accepts the key for ${instance.instanceId}; registering again`);
      await this.instances.deleteIfInstance(instance.instanceId);
      this.startRegistration();
      return;
    }
    if (reply.status !== 200) {
      this.logger.warn(`Hydra Connect heartbeat returned HTTP ${reply.status}`);
      return;
    }
    HeartbeatResponseSchema.parse(reply.body);
    await this.instances.recordHeartbeat();
  }

  /** The Hydra OS version, which plugins are enabled, and whether this is a sim hub. */
  buildHeartbeat(): HeartbeatBody {
    return {
      hydraosVersion: hydraosVersion(),
      sim: isSimulation(),
      plugins: [...this.enabledPlugins].sort().map((name) => ({
        name,
        version: name === pluginManifest.id ? pluginManifest.version : UNKNOWN_PLUGIN_VERSION,
        enabled: true,
      })),
    };
  }
}
