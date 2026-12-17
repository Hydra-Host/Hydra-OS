import { Injectable } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import type {
  CreateRegionRequest,
  DcimRegion,
  RegionListQuery,
  RegionListResponse,
  UpdateRegionRequest,
} from '@repo/api-client';
import { RegionRecord } from '@repo/global-catalogs';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ZoneRecord } from 'src/zones/zone.record';
import { RegionAssignmentService } from './region-assignment.service';
import { loadRegionSeeds } from './region-seed';
import { RegionPresenter } from './region.presenter';

function changesAssignment(input: UpdateRegionRequest): boolean {
  return (
    input.boundary !== undefined ||
    input.centroidLat !== undefined ||
    input.centroidLng !== undefined ||
    input.priority !== undefined
  );
}

@Injectable()
export class RegionsService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly contextService: ContextService,
    private readonly regionAssignment: RegionAssignmentService,
    @Logger(RegionsService.name) private readonly logger: LoggerService,
  ) {}

  async list(query: RegionListQuery): Promise<RegionListResponse> {
    const page = await RegionRecord.listPaginated(query);
    const zoneCounts = await ZoneRecord.countByRegionIds(page.data.map((record) => record.data.id));
    return { ...page, data: page.data.map((record) => this.present(record, zoneCounts.get(record.data.id) ?? 0)) };
  }

  async findById(id: string): Promise<DcimRegion> {
    const [record, zoneCount] = await Promise.all([RegionRecord.findByIdOrThrow(id), this.zoneCount(id)]);
    return this.present(record, zoneCount);
  }

  async create(input: CreateRegionRequest): Promise<DcimRegion> {
    this.contextService.requireInstanceOperator();
    const record = await ActiveRecordRegistry.transaction(async (tx) => {
      const created = await RegionRecord.createOne(input, tx);
      await this.regionAssignment.recomputeAllZones(tx);
      return created;
    });
    this.audit('created', record);
    return this.present(record, await this.zoneCount(record.data.id));
  }

  async update(id: string, input: UpdateRegionRequest): Promise<DcimRegion> {
    this.contextService.requireInstanceOperator();
    const record = await ActiveRecordRegistry.transaction(async (tx) => {
      const updated = await RegionRecord.updateById(id, input, tx);
      if (changesAssignment(input)) await this.regionAssignment.recomputeAllZones(tx);
      return updated;
    });
    this.audit('updated', record);
    return this.present(record, await this.zoneCount(id));
  }

  async delete(id: string): Promise<void> {
    this.contextService.requireInstanceOperator();
    const record = await RegionRecord.deleteById(id);
    this.audit('deleted', record);
  }

  async seedRegionsIfEmpty(): Promise<number> {
    if ((await this.prisma.region.count()) > 0) return 0;

    const seeds = loadRegionSeeds();
    const writes = seeds.map((seed) => {
      const data = {
        name: seed.name,
        description: seed.description ?? null,
        boundary: seed.boundary,
        centroidLat: seed.centroidLat,
        centroidLng: seed.centroidLng,
        priority: seed.priority,
        color: seed.color ?? null,
      };
      return this.prisma.region.upsert({
        where: { slug: seed.slug },
        create: { slug: seed.slug, ...data },
        update: data,
      });
    });
    await this.prisma.$transaction(writes);
    return seeds.length;
  }

  private async zoneCount(regionId: string): Promise<number> {
    const counts = await ZoneRecord.countByRegionIds([regionId]);
    return counts.get(regionId) ?? 0;
  }

  private present(record: RegionRecord, zoneCount: number): DcimRegion {
    return RegionPresenter.toResponse(record, zoneCount, () =>
      this.logger.error(`Region ${record.data.slug} has an invalid boundary geometry; returning an empty boundary`),
    );
  }

  private audit(verb: 'created' | 'updated' | 'deleted', record: RegionRecord): void {
    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `Region ${verb}: ${record.data.slug} (${record.data.id}) | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );
  }
}
