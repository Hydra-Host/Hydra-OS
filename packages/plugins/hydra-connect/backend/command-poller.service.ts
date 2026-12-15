import { PLUGIN_REDIS_CLIENT, type PluginRedisClient } from '@hydrahost/plugin-sdk';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { CommandSchema, typeIdSchema, type Command } from '@repo/hydra-connect-client';
import { getErrorMessage, sleep } from '@repo/utils';
import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';

import type { HydraConnectConfig } from '../schemas';
import { HYDRA_CONNECT_CONFIG } from './config.token';
import { ConnectClient } from './connect.client';
import {
  COMMANDS_BACKOFF_BASE_MS,
  COMMANDS_BACKOFF_MAX_MS,
  COMMANDS_IDLE_MS,
  COMMANDS_LEADER_KEY,
  COMMANDS_LEADER_RENEW_MS,
  COMMANDS_LEADER_TTL_SECONDS,
  COMMANDS_POLL_TIMEOUT_MS,
  COMMANDS_WAIT_SECONDS,
} from './connector.constants';
import { InstanceRepository, type InstanceRow, type InstanceStore } from './instance.repository';

// Parsed loosely first so a command type this hub doesn't know is acked rather than failing the batch.
const PollReplySchema = z.object({
  commands: z.array(z.looseObject({ id: typeIdSchema('cmd'), type: z.string() })),
});

type AckResult = Record<string, unknown>;

const UNSUPPORTED: AckResult = { error: 'unsupported' };

/** Long-polls Hydra Connect for commands from one replica at a time, handles each and acks it. */
@Injectable()
export class CommandPollerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(CommandPollerService.name);
  private readonly token = randomUUID();
  protected running = false;
  private readonly shutdown = new AbortController();
  private leader = false;
  private renewTimer: NodeJS.Timeout | null = null;
  private inFlight: AbortController | null = null;
  // Handled but not yet acked, so a failed ack is retried without handling the command twice.
  private readonly handled = new Map<string, AckResult>();

  constructor(
    @Inject(HYDRA_CONNECT_CONFIG) private readonly config: HydraConnectConfig,
    private readonly client: ConnectClient,
    @Inject(InstanceRepository) private readonly instances: InstanceStore,
    @Inject(PLUGIN_REDIS_CLIENT) private readonly redis: PluginRedisClient,
  ) {}

  onApplicationBootstrap(): void {
    this.start();
  }

  async onApplicationShutdown(): Promise<void> {
    this.shutdown.abort();
    this.inFlight?.abort();
    await this.resign();
  }

  private get stopped(): boolean {
    return this.shutdown.signal.aborted;
  }

  start(): void {
    if (this.running || this.stopped || !this.config.enabled) return;
    this.running = true;
    void this.run().finally(() => {
      this.running = false;
    });
  }

  private async run(): Promise<void> {
    let failures = 0;
    while (!this.stopped) {
      const instance = await this.instances.find().catch((error: unknown) => {
        this.logger.warn(`Hydra Connect command poll could not read the registration: ${getErrorMessage(error)}`);
        return null;
      });
      if (!instance || !(await this.lead())) {
        await this.sleep(COMMANDS_IDLE_MS);
        continue;
      }
      let settled = false;
      try {
        settled = await this.pollOnce(instance);
      } catch (error) {
        if (this.stopped) return;
        this.logger.warn(`Hydra Connect command poll failed: ${getErrorMessage(error)}`);
      }
      failures = settled ? 0 : failures + 1;
      if (failures > 0) {
        await this.sleep(Math.min(COMMANDS_BACKOFF_BASE_MS * 2 ** (failures - 1), COMMANDS_BACKOFF_MAX_MS));
      }
    }
  }

  /** One long-poll. False when it should back off: an error reply, or a command left unacked. */
  async pollOnce(instance: InstanceRow): Promise<boolean> {
    this.inFlight = new AbortController();
    const reply = await this.client
      .request(`/commands?waitSeconds=${COMMANDS_WAIT_SECONDS}`, {
        method: 'GET',
        apiKey: instance.apiKey,
        timeoutMs: COMMANDS_POLL_TIMEOUT_MS,
        signal: this.inFlight.signal,
      })
      .finally(() => {
        this.inFlight = null;
      });
    if (reply.status !== 200) {
      this.logger.warn(`Hydra Connect command poll returned HTTP ${reply.status}`);
      return false;
    }

    const { commands } = PollReplySchema.parse(reply.body);
    // Anything not returned again was acked or has expired.
    const pending = new Set<string>(commands.map((command) => command.id));
    for (const id of this.handled.keys()) if (!pending.has(id)) this.handled.delete(id);

    let settled = true;
    for (const raw of commands) {
      if (this.stopped || !this.leader) return false;
      const result = this.handled.get(raw.id) ?? (await this.handle(raw));
      if (!result) {
        settled = false;
        continue;
      }
      this.handled.set(raw.id, result);
      if (await this.ack(instance, raw.id, result)) this.handled.delete(raw.id);
      else settled = false;
    }
    return settled;
  }

  /** The ack result, or null to leave the command for a later poll. */
  private async handle(raw: { id: string; type: string }): Promise<AckResult | null> {
    const parsed = CommandSchema.safeParse(raw);
    if (!parsed.success) {
      this.logger.warn(`Ignoring Hydra Connect command ${raw.id} of unsupported type ${JSON.stringify(raw.type)}`);
      return UNSUPPORTED;
    }
    const command: Command = parsed.data;
    switch (command.type) {
      case 'update_notice': {
        const { version, url } = command.payload;
        this.logger.log(`Hydra Connect reports Hydra OS ${version} is available: ${url}`);
        await this.instances.recordUpdateNotice({ version, url, at: new Date(command.createdAt) });
        return {};
      }
    }
  }

  private async ack(instance: InstanceRow, id: string, result: AckResult): Promise<boolean> {
    const reply = await this.client.post(`/commands/${id}/ack`, { result }, instance.apiKey);
    // 404: it expired, or was acked by an earlier attempt whose reply was lost.
    if (reply.status === 200 || reply.status === 404) return true;
    this.logger.warn(`Hydra Connect command ack for ${id} returned HTTP ${reply.status}`);
    return false;
  }

  /** Takes or keeps the leader lock; the renew timer drops leadership (and the poll) if it lapses. */
  protected async lead(): Promise<boolean> {
    if (this.leader) return true;
    const acquired = await this.redis
      .setIfAbsent(COMMANDS_LEADER_KEY, this.token, COMMANDS_LEADER_TTL_SECONDS)
      .catch(() => false);
    if (!acquired) return false;
    this.logger.log('Took the Hydra Connect command poll lock');
    this.leader = true;
    this.renewTimer = setInterval(() => void this.renew(), COMMANDS_LEADER_RENEW_MS);
    return true;
  }

  protected async renew(): Promise<void> {
    const kept = await this.redis
      .extendIfValue(COMMANDS_LEADER_KEY, this.token, COMMANDS_LEADER_TTL_SECONDS)
      .catch(() => false);
    if (kept) return;
    this.logger.warn('Lost the Hydra Connect command poll lock; another replica will poll');
    this.dropLeadership();
    this.inFlight?.abort();
  }

  private dropLeadership(): void {
    this.leader = false;
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.renewTimer = null;
  }

  private async resign(): Promise<void> {
    if (!this.leader) return;
    this.dropLeadership();
    // On failure the key expires on its own.
    await this.redis.deleteIfValue(COMMANDS_LEADER_KEY, this.token).catch(() => false);
  }

  protected sleep(ms: number): Promise<void> {
    return sleep(ms, this.shutdown.signal).catch(() => undefined);
  }
}
