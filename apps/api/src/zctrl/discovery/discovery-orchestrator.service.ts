import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JobType, Prisma, ZoneNetworkType } from '@repo/database';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { randomUUID } from 'node:crypto';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { ObserveEnforceMode, parseObserveEnforceMode } from 'src/common/observe-enforce-mode';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { OPEN_COMMISSION_JOB_STATUSES } from 'src/utils/settle-commission-job';
import { applyMutations, DISCOVERY_NETWORK_ROWS_MODE_ENV, type NetworkRowsMode } from './apply-mutations';
import { CollectorRegistry } from './collectors/collector.registry';
import type { CollectorContext, DeviceMutation, RawCollectorBundle } from './collectors/collector.types';
import { interfaceNameResolver } from './collectors/interface-name';
import { ComposerRegistry } from './composers/composer.registry';
import { DiscoveryEventsService } from './discovery-events.service';
import { DiscoveryRunIssueRecorder } from './discovery-run-issue.recorder';
import { DiscoveryS3UploadService } from './discovery-s3-upload.service';
import { DiscoveryEvent } from './discovery.events';
import { countUpserts, mergeMutations } from './merge-mutations';

@Injectable()
export class DiscoveryOrchestratorService {
  private readonly networkRowsMode: ObserveEnforceMode;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly collectorRegistry: CollectorRegistry,
    private readonly composerRegistry: ComposerRegistry,
    private readonly s3: DiscoveryS3UploadService,
    private readonly events: DiscoveryEventsService,
    private readonly recorder: DiscoveryRunIssueRecorder,
    @Logger(DiscoveryOrchestratorService.name) private readonly logger: LoggerService,
    private readonly deviceTelemetrySync: DeviceTelemetrySync,
    configService: ConfigService,
  ) {
    this.networkRowsMode = parseObserveEnforceMode(
      DISCOVERY_NETWORK_ROWS_MODE_ENV,
      configService.get<string>(DISCOVERY_NETWORK_ROWS_MODE_ENV),
    );
  }

  async runDiscovery(input: {
    deviceId: string;
    zonePrefix: string;
    jobId: string;
    bundle: RawCollectorBundle;
    collectorCount: number;
  }): Promise<void> {
    const { deviceId, zonePrefix, jobId, bundle, collectorCount } = input;
    const runId = randomUUID();
    const startedAt = new Date();
    const runTimestamp = DiscoveryS3UploadService.runTimestamp(startedAt);
    const s3Prefix = DiscoveryS3UploadService.prefixFor(deviceId, runTimestamp);

    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      include: {
        server: true,
        jobs: {
          where: { jobType: JobType.Commission, status: { in: OPEN_COMMISSION_JOB_STATUSES } },
          select: { id: true },
          take: 1,
        },
        zone: { select: { networkType: true, eastWestNetworkType: true, defaultEgressType: true } },
      },
    });
    if (!device) {
      this.logger.warn(`Discovery received for unknown device id=${deviceId}; no Device row yet — skipping`, jobId);
      return;
    }

    const bridgeCollectorVersion = extractCollectorVersion(bundle);

    await this.prisma.discoveryRun.create({
      data: {
        id: runId,
        deviceId: device.id,
        status: 'STARTED',
        jobId,
        zonePrefix,
        handlerVersion: process.env.GIT_SHA ?? 'dev',
        bridgeCollectorVersion,
        s3Prefix,
        collectorsExpected: collectorCount,
        collectorsReceived: Object.keys(bundle).length,
        startedAt,
      },
    });

    this.events.emit(DiscoveryEvent.RunStarted, {
      runId,
      deviceId: device.id,
      jobId,
      zonePrefix,
      startedAt,
    });

    const resolveInterfaceName = interfaceNameResolver(bundle.ip_a);
    const { zone, jobs, ...deviceRow } = device;
    const ctx: CollectorContext = {
      runId,
      deviceId: device.id,
      device: deviceRow,
      rawBundle: bundle,
      logger: this.logger,
      resolveInterfaceName,
      zoneEastWestNetworkType: zone?.eastWestNetworkType ?? null,
      zoneDefaultEgressType: zone?.defaultEgressType ?? null,
    };

    const buffered: DeviceMutation = {};
    const collectorsApplied: string[] = [];
    const collectorsSkipped: string[] = [];

    for (const [collector, raw] of Object.entries(bundle)) {
      await this.s3.uploadCollectorPayload(deviceId, runTimestamp, collector, raw);
      const rawBytes = typeof raw === 'string' ? raw.length : safeByteLength(raw);
      this.events.emit(DiscoveryEvent.CollectorReceived, {
        runId,
        deviceId: device.id,
        collector,
        rawBytes,
      });

      const handler = this.collectorRegistry.get(collector);
      if (!handler) {
        collectorsSkipped.push(collector);
        await this.recorder.record({
          runId,
          deviceId: device.id,
          phase: 'HANDLER',
          collector,
          code: 'NO_HANDLER',
          severity: 'INFO',
        });
        continue;
      }

      // a vpc zone seeds its interfaces, discovery must not rewrite them
      if (zone?.networkType === ZoneNetworkType.VPC && handler.vpcSkip) {
        collectorsSkipped.push(collector);
        await this.recorder.record({
          runId,
          deviceId: device.id,
          phase: 'HANDLER',
          collector,
          code: 'VPC_ZONE',
          severity: 'INFO',
        });
        continue;
      }

      const parsed = handler.schema.safeParse(raw);
      if (!parsed.success) {
        collectorsSkipped.push(collector);
        await this.recorder.record({
          runId,
          deviceId: device.id,
          phase: 'SCHEMA',
          collector,
          code: 'PARSE_FAILED',
          severity: 'WARN',
          detail: JSON.parse(JSON.stringify(parsed.error.issues.slice(0, 5))) as Prisma.InputJsonValue,
        });
        this.events.emit(DiscoveryEvent.CollectorInvalid, {
          runId,
          deviceId: device.id,
          collector,
          issues: parsed.error.issues,
        });
        continue;
      }

      try {
        const mutation = await handler.handle(parsed.data, ctx);
        mergeMutations(buffered, mutation, resolveInterfaceName);
        collectorsApplied.push(collector);
        for (const warning of mutation.warnings ?? []) {
          await this.recorder.record({
            runId,
            deviceId: device.id,
            phase: 'HANDLER',
            collector,
            code: 'WARN',
            severity: 'INFO',
            detail: warning,
          });
        }
        this.events.emit(DiscoveryEvent.CollectorApplied, {
          runId,
          deviceId: device.id,
          collector,
          warnings: mutation.warnings ?? [],
          deviceUpdateKeys: Object.keys(mutation.deviceUpdate ?? {}),
          serverUpdateKeys: Object.keys(mutation.serverUpdate ?? {}),
          upsertCounts: countUpserts(mutation.upserts),
        });
      } catch (error) {
        collectorsSkipped.push(collector);
        const message = getErrorMessage(error);
        await this.recorder.record({
          runId,
          deviceId: device.id,
          phase: 'HANDLER',
          collector,
          code: 'HANDLER_THREW',
          severity: 'ERROR',
          detail: message,
        });
        this.events.emit(DiscoveryEvent.CollectorFailed, {
          runId,
          deviceId: device.id,
          collector,
          error: message,
        });
      }
    }

    const composersApplied: string[] = [];
    for (const composer of this.composerRegistry.all()) {
      // same for the addresses and the ipmi interface of a vpc zone
      if (zone?.networkType === ZoneNetworkType.VPC && composer.vpcSkip) {
        await this.recorder.record({
          runId,
          deviceId: device.id,
          phase: 'COMPOSER',
          composer: composer.name,
          code: 'VPC_ZONE',
          severity: 'INFO',
        });
        continue;
      }

      try {
        const mutation = await composer.compose(ctx, buffered);
        mergeMutations(buffered, mutation, resolveInterfaceName);
        composersApplied.push(composer.name);
        for (const warning of mutation.warnings ?? []) {
          await this.recorder.record({
            runId,
            deviceId: device.id,
            phase: 'COMPOSER',
            composer: composer.name,
            code: 'WARN',
            severity: 'INFO',
            detail: warning,
          });
        }
        this.events.emit(DiscoveryEvent.ComposerApplied, {
          runId,
          deviceId: device.id,
          composer: composer.name,
          warnings: mutation.warnings ?? [],
        });
      } catch (error) {
        const message = getErrorMessage(error);
        await this.recorder.record({
          runId,
          deviceId: device.id,
          phase: 'COMPOSER',
          composer: composer.name,
          code: 'COMPOSER_THREW',
          severity: 'ERROR',
          detail: message,
        });
        this.events.emit(DiscoveryEvent.ComposerFailed, {
          runId,
          deviceId: device.id,
          composer: composer.name,
          error: message,
        });
      }
    }

    const inCommissioning = device.role == null || jobs.length > 0;
    const networkRows: NetworkRowsMode = inCommissioning
      ? 'apply'
      : this.networkRowsMode === 'enforce'
        ? 'hold'
        : 'observe';

    try {
      const applyResult = await applyMutations(this.prisma, device.id, buffered, this.logger, {
        resolveInterfaceName,
        networkRows,
        jobId,
      });
      this.deviceTelemetrySync.markDirty([device.id]);
      for (const clash of applyResult.interfaceMacClashes) {
        await this.recorder.record({
          runId,
          deviceId: device.id,
          phase: 'COMMIT',
          code: 'INTERFACE_MAC_CLASH',
          severity: 'WARN',
          detail: { ...clash },
        });
      }
      for (const issue of applyResult.issues) {
        await this.recorder.record({
          runId,
          deviceId: device.id,
          phase: 'COMMIT',
          collector: issue.collector ?? 'ib_data',
          code: issue.code,
          severity: issue.severity,
          detail: issue.detail,
        });
      }
      if (applyResult.upsertCounts['serverUpdate:skipped']) {
        await this.recorder.record({
          runId,
          deviceId: device.id,
          phase: 'COMMIT',
          code: 'SERVER_ROW_ABSENT',
          severity: 'INFO',
          detail: 'serverUpdate deferred: no Server row exists yet — qualify writes it when it creates the row',
        });
      }
    } catch (error) {
      const message = getErrorMessage(error);
      await this.recorder.record({
        runId,
        deviceId: device.id,
        phase: 'COMMIT',
        code: 'COMMIT_FAILED',
        severity: 'ERROR',
        detail: message,
      });
      await this.finaliseRun({
        runId,
        startedAt,
        status: 'FAILED',
        collectorsApplied,
        collectorsSkipped,
        composersApplied,
      });
      this.events.emit(DiscoveryEvent.RunFailed, {
        runId,
        deviceId: device.id,
        jobId,
        phase: 'commit',
        error: message,
      });
      throw error;
    }

    const durationMs = Date.now() - startedAt.getTime();
    const issuesBySeverity = await this.prisma.discoveryRunIssue.groupBy({
      by: ['severity'],
      where: { runId },
      _count: { _all: true },
    });
    const issueCount = issuesBySeverity.reduce((sum, row) => sum + row._count._all, 0);
    const blockingIssueCount = issuesBySeverity
      .filter((row) => row.severity === 'WARN' || row.severity === 'ERROR')
      .reduce((sum, row) => sum + row._count._all, 0);
    const status: 'SUCCEEDED' | 'PARTIAL' =
      collectorsSkipped.length > 0 || blockingIssueCount > 0 ? 'PARTIAL' : 'SUCCEEDED';

    await this.finaliseRun({ runId, startedAt, status, collectorsApplied, collectorsSkipped, composersApplied });

    this.events.emit(DiscoveryEvent.RunCompleted, {
      runId,
      deviceId: device.id,
      zonePrefix,
      jobId,
      serverUpdate: buffered.serverUpdate ?? null,
      rawBundle: bundle,
      collectorsApplied,
      collectorsSkipped,
      composersApplied,
      issueCount,
      durationMs,
    });
  }

  private async finaliseRun(args: {
    runId: string;
    startedAt: Date;
    status: 'SUCCEEDED' | 'PARTIAL' | 'FAILED';
    collectorsApplied: string[];
    collectorsSkipped: string[];
    composersApplied: string[];
  }): Promise<void> {
    const completedAt = new Date();
    await this.prisma.discoveryRun.update({
      where: { id: args.runId },
      data: {
        status: args.status,
        completedAt,
        durationMs: completedAt.getTime() - args.startedAt.getTime(),
        collectorsApplied: args.collectorsApplied,
        collectorsSkipped: args.collectorsSkipped,
        composersApplied: args.composersApplied,
      },
    });
  }
}

function extractCollectorVersion(bundle: RawCollectorBundle): string | null {
  const meta = bundle.collection_metadata;
  if (meta && typeof meta === 'object' && 'collector_version' in meta) {
    const value = (meta as { collector_version?: unknown }).collector_version;
    return typeof value === 'string' ? value : null;
  }
  return null;
}

function safeByteLength(value: unknown): number {
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}
