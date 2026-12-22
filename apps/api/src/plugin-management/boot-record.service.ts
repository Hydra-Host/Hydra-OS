import { databaseLayerRevision, parseDbLayerSwitch, pluginManagement } from '@hydrahost/plugins-config';
import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { hostname } from 'node:os';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LoggerService } from 'src/logger/logger.service';

import { type BootRecord, PLUGIN_LAYER_STORE, type PluginLayerStore } from './plugin-layer-store';
import { recoveryOf } from './recovery';

const REFRESH_INTERVAL_MS = 60 * 1000;
// a boot record refreshes each minute, and three missed refreshes mean that the process is gone
export const BOOT_RECORD_LIVE_WINDOW_MS = 3 * REFRESH_INTERVAL_MS;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

@Injectable()
export class BootRecordService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly startedAt = new Date();
  private readonly hostname = hostname();
  private readonly id = `${this.hostname}:${process.pid}:${this.startedAt.toISOString()}`;
  private timer: NodeJS.Timeout | undefined;
  private write: Promise<void> = Promise.resolve();

  constructor(
    @Inject(PLUGIN_LAYER_STORE) private readonly store: PluginLayerStore,
    @Logger(BootRecordService.name) private readonly logger: LoggerService,
  ) {}

  onApplicationBootstrap(): void {
    if (pluginManagement === 'off') return;
    this.write = this.start();
    this.timer = setInterval(() => {
      this.write = this.refresh();
    }, REFRESH_INTERVAL_MS);
    this.timer.unref();
  }

  // the database pool ends in onModuleDestroy of the Prisma module, so the delete cannot wait for onApplicationShutdown
  async onModuleDestroy(): Promise<void> {
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
    await this.write;
    await this.failSoft('removed', () => this.store.deleteBootRecords([this.id]));
  }

  private async start(): Promise<void> {
    await this.failSoft('written', () => this.store.upsertBootRecord(this.record()));
    await this.failSoft('cleaned', () => this.dropDeadRecordsOfThisHost());
  }

  private async refresh(): Promise<void> {
    await this.failSoft('written', async () => {
      await this.store.upsertBootRecord(this.record());
      await this.store.pruneBootRecords(BOOT_RECORD_LIVE_WINDOW_MS);
    });
  }

  // a crashed process leaves its record. A pid that also runs on this host stays until the live window ends.
  private async dropDeadRecordsOfThisHost(): Promise<void> {
    const records = await this.store.bootRecordsOfHost(this.hostname);
    const dead = records.filter((record) => record.id !== this.id && !isRunning(record.pid));
    if (dead.length > 0) await this.store.deleteBootRecords(dead.map((record) => record.id));
  }

  // a failed write must not stop the hub: the record only feeds the restart banner
  private async failSoft(action: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logger.warn(`Plugin config boot record was not ${action}: ${getErrorMessage(error)}`);
    }
  }

  private record(): Omit<BootRecord, 'lastSeenAt'> {
    const recovery = recoveryOf(parseDbLayerSwitch(process.env));
    return {
      id: this.id,
      hostname: this.hostname,
      pid: process.pid,
      revision: databaseLayerRevision ?? null,
      recovery: recovery === null ? null : String(recovery),
      startedAt: this.startedAt,
    };
  }
}
