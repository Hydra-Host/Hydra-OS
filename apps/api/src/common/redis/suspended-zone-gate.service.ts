import { Injectable } from '@nestjs/common';
import type { Prisma } from '@repo/database';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';

export const SUSPENDED_ZONE_CACHE_MS = 30_000;

export const SUSPENDED_ZONE_WHERE = {
  deletedAt: null,
  organization: { suspendedAt: { not: null } },
} satisfies Prisma.ZoneWhereInput;

export const LIVE_ZONE_WHERE = {
  deletedAt: null,
  organization: { suspendedAt: null },
} satisfies Prisma.ZoneWhereInput;

@Injectable()
export class SuspendedZoneGate {
  private suspendedZoneIds: ReadonlySet<string> | null = null;
  private loadedAt = 0;
  private refresh: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaClient,
    @Logger(SuspendedZoneGate.name) private readonly logger: LoggerService,
  ) {}

  async isSuspended(zoneId: string): Promise<boolean> {
    await this.refreshIfStale();
    return this.suspendedZoneIds?.has(zoneId) ?? false;
  }

  private refreshIfStale(): Promise<void> {
    if (this.suspendedZoneIds !== null && Date.now() - this.loadedAt < SUSPENDED_ZONE_CACHE_MS) {
      return Promise.resolve();
    }
    this.refresh ??= this.load().finally(() => {
      this.refresh = null;
    });
    return this.refresh;
  }

  // a failed read keeps the last good set: a database error must not reopen writes for a suspended zone
  private async load(): Promise<void> {
    try {
      const zones = await this.prisma.zone.findMany({
        where: SUSPENDED_ZONE_WHERE,
        select: { id: true },
      });
      this.suspendedZoneIds = new Set(zones.map((zone) => zone.id));
      this.loadedAt = Date.now();
    } catch (error) {
      this.logger.warn(`Could not read the suspended zones; keeping the last known set: ${getErrorMessage(error)}`);
    }
  }
}
