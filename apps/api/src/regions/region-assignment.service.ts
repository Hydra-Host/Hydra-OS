import { Injectable } from '@nestjs/common';
import type { Prisma } from '@repo/database';
import {
  assignZone,
  loadRegions,
  recomputeAllZones,
  type LoadedRegion,
  type RecomputeSummary,
} from '@repo/global-catalogs';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';

@Injectable()
export class RegionAssignmentService {
  constructor(
    private readonly prisma: PrismaClient,
    @Logger(RegionAssignmentService.name) private readonly logger: LoggerService,
  ) {}

  loadRegions(tx?: Prisma.TransactionClient): Promise<LoadedRegion[]> {
    return loadRegions(tx ?? this.prisma, (slug) => this.warnInvalidBoundary(slug));
  }

  assignZone(zoneId: string, regions?: LoadedRegion[]): Promise<string | null> {
    return assignZone(this.prisma, zoneId, (slug) => this.warnInvalidBoundary(slug), regions);
  }

  async assignZoneSafe(zoneId: string): Promise<void> {
    try {
      await this.assignZone(zoneId);
    } catch (error) {
      this.logger.error(`Failed to assign region for zone ${zoneId}: ${getErrorMessage(error)}`);
    }
  }

  recomputeAllZones(tx?: Prisma.TransactionClient): Promise<RecomputeSummary> {
    if (!tx)
      return this.prisma.$transaction((client) => recomputeAllZones(client, (slug) => this.warnInvalidBoundary(slug)));
    return recomputeAllZones(tx, (slug) => this.warnInvalidBoundary(slug));
  }

  private warnInvalidBoundary(regionSlug: string): void {
    this.logger.error(
      `Region ${regionSlug} has an invalid boundary geometry; excluding it from point-in-polygon but keeping it for the centroid fallback`,
    );
  }
}
