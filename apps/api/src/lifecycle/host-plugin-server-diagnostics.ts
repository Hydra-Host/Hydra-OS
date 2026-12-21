import type {
  PluginDeviceBootTrail,
  PluginDeviceHealthSnapshot,
  PluginJobLogsPage,
  PluginJobSolLogsPage,
  PluginReadBootTrailRequest,
  PluginReadHealthSnapshotRequest,
  PluginReadJobLogsRequest,
  PluginReadJobSolLogsRequest,
  PluginServerDiagnostics,
} from '@hydrahost/plugin-sdk';
import { Inject, Injectable } from '@nestjs/common';
import { ServerLifecycleStatus } from '@repo/database';
import { BootTrailReader, HealthSnapshotReader } from '@repo/device-domain';
import { type DiagnosticsLogger, JobLogStreamReader, SolLogReader } from '@repo/lifecycle';
import type Redis from 'ioredis';
import { Logger } from 'src/common/decorators/logger.decorator';
import { REDIS_CLIENT } from 'src/common/redis';
import { PrismaClient } from 'src/prisma/prisma.client';

// No authz here by design: plugins gate their own callers (operator-only), the trust boundary of `PLUGIN_SERVER_DIAGNOSTICS`.
@Injectable()
export class HostPluginServerDiagnostics implements PluginServerDiagnostics {
  private readonly bootTrail: BootTrailReader;
  private readonly healthSnapshots: HealthSnapshotReader;
  private readonly jobLogs: JobLogStreamReader;
  private readonly solLogs: SolLogReader;

  constructor(
    @Inject(REDIS_CLIENT) redis: Redis,
    @Inject(PrismaClient) prisma: Pick<PrismaClient, 'interface' | 'lifecycleJob'>,
    @Logger(HostPluginServerDiagnostics.name) logger: DiagnosticsLogger,
  ) {
    this.bootTrail = new BootTrailReader(redis, prisma);
    this.healthSnapshots = new HealthSnapshotReader(redis);
    this.jobLogs = new JobLogStreamReader(redis, logger);
    this.solLogs = new SolLogReader(redis, logger);
  }

  readBootTrail(input: PluginReadBootTrailRequest): Promise<PluginDeviceBootTrail> {
    const lifecycleStatus = Object.values(ServerLifecycleStatus).find((status) => status === input.lifecycleStatus);
    return this.bootTrail.read({ ...input, lifecycleStatus: lifecycleStatus ?? null });
  }

  readHealthSnapshot(input: PluginReadHealthSnapshotRequest): Promise<PluginDeviceHealthSnapshot | null> {
    return this.healthSnapshots.read(input.zoneId, input.deviceId);
  }

  readJobLogs(input: PluginReadJobLogsRequest): Promise<PluginJobLogsPage> {
    return this.jobLogs.readPage(input.zoneId, input.jobId, input.cursor, input.limit);
  }

  readJobSolLogs(input: PluginReadJobSolLogsRequest): Promise<PluginJobSolLogsPage> {
    return this.solLogs.getLogsPage(input.zoneId, input.jobId, input.cursor, input.limit);
  }
}
