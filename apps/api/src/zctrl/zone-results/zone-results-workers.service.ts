import { Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ZoneApprovalState } from '@repo/database';
import { RESULTS_QUEUE_NAME, zoneResultsQueuePrefix } from '@repo/hub-zctrl-protocol';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ZONE_RESULT_SINK, type ZoneResultSink } from './zone-result-sink';

const labelOf = (zoneId: string) => `results:${zoneId}`;

@Injectable()
export class ZoneResultsWorkersService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly attached = new Set<string>();
  private reconciling = false;

  constructor(
    private readonly prisma: PrismaClient,
    @Inject(ZONE_RESULT_SINK) private readonly sink: ZoneResultSink,
    @Logger(ZoneResultsWorkersService.name) private readonly logger: LoggerService,
  ) {}

  get zoneIds(): ReadonlySet<string> {
    return this.attached;
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.reconcile();
  }

  async onModuleDestroy(): Promise<void> {
    for (const zoneId of [...this.attached]) await this.detach(zoneId);
  }

  @Cron(CronExpression.EVERY_MINUTE, { name: 'zone-results-workers' })
  async handleCron(): Promise<void> {
    await this.reconcile();
  }

  async reconcile(): Promise<void> {
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      const zones = await this.prisma.zone.findMany({
        where: { deletedAt: null, approvalState: ZoneApprovalState.APPROVED },
        select: { id: true },
      });
      const live = new Set(zones.map((zone) => zone.id));
      for (const zoneId of live) if (!this.attached.has(zoneId)) this.attach(zoneId);
      for (const zoneId of [...this.attached]) if (!live.has(zoneId)) await this.detach(zoneId);
    } catch (error) {
      this.logger.error(`zone results worker reconcile failed: ${getErrorMessage(error)}`);
    } finally {
      this.reconciling = false;
    }
  }

  private attach(zoneId: string): void {
    this.sink.attach({
      label: labelOf(zoneId),
      prefix: zoneResultsQueuePrefix(zoneId),
      queueName: RESULTS_QUEUE_NAME,
      zoneId,
    });
    this.attached.add(zoneId);
    this.logger.log(`attached zone results source label=${labelOf(zoneId)} prefix=${zoneResultsQueuePrefix(zoneId)}`);
  }

  private async detach(zoneId: string): Promise<void> {
    await this.sink.detach(labelOf(zoneId));
    this.attached.delete(zoneId);
    this.logger.log(`detached zone results source label=${labelOf(zoneId)}`);
  }
}
