import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import type {
  AttachColocationZoneRequest,
  Colocation,
  ColocationDetail,
  ColocationListQuery,
  ColocationListResponse,
  ColocationZoneAttachConflict,
  ColocationZoneListQuery,
  ColocationZoneListResponse,
  CreateColocationRequest,
  UpdateColocationRequest,
} from '@repo/api-client';
import {
  ColocationRecord,
  FacilityRecord,
  lockColocationZoneWrites,
  lockZoneAttachment,
  type ColocationSite,
} from '@repo/global-catalogs';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { SupportContactRecord } from 'src/common/support-contact.record';
import { LoggerService } from 'src/logger/logger.service';
import { ZoneRecord } from 'src/zones/zone.record';
import { ColocationPresenter } from './colocation.presenter';

// A tombstoned facility is withheld, so the move dialog never names a facility the API would 404 on.
function moveConflict(current: ColocationSite): ColocationZoneAttachConflict {
  const facility = current.facility && !current.facility.deletedAt ? current.facility : null;
  return {
    message: `Zone is already attached to "${current.name}"; resubmit with confirmMove to move it`,
    colocationId: current.id,
    colocationName: current.name,
    facility: facility && { id: facility.id, name: facility.name },
  };
}

@Injectable()
export class ColocationsService {
  constructor(
    private readonly contextService: ContextService,
    @Logger(ColocationsService.name) private readonly logger: LoggerService,
  ) {}

  async list(facilityId: string, query: ColocationListQuery): Promise<ColocationListResponse> {
    const [, page] = await Promise.all([
      FacilityRecord.findByIdOrThrow(facilityId),
      ColocationRecord.listPaginatedByFacility(facilityId, query),
    ]);
    const ids = page.data.map((record) => record.data.id);
    const [zoneCounts, contactCounts] = await Promise.all([
      ZoneRecord.countByColocationIds(ids),
      ColocationRecord.contactCounts(ids),
    ]);
    return {
      ...page,
      data: page.data.map((record) =>
        ColocationPresenter.toResponse(
          record,
          zoneCounts.get(record.data.id) ?? 0,
          contactCounts.get(record.data.id) ?? 0,
        ),
      ),
    };
  }

  async findById(facilityId: string, colocationId: string): Promise<ColocationDetail> {
    const record = await ColocationRecord.findInFacilityOrThrow(facilityId, colocationId);
    const [zoneCount, contactCounts, contacts] = await Promise.all([
      this.zoneCount(colocationId),
      ColocationRecord.contactCounts([colocationId]),
      SupportContactRecord.listFor('colocationId', colocationId),
    ]);
    return ColocationPresenter.toDetailResponse(record, zoneCount, contactCounts.get(colocationId) ?? 0, contacts);
  }

  async create(facilityId: string, input: CreateColocationRequest): Promise<Colocation> {
    this.contextService.requireInstanceOperator();
    const record = await ColocationRecord.createInFacility(facilityId, input);
    this.audit('created', record);
    return ColocationPresenter.toResponse(record, 0, 0);
  }

  async update(facilityId: string, colocationId: string, input: UpdateColocationRequest): Promise<Colocation> {
    this.contextService.requireInstanceOperator();
    const record = await ColocationRecord.updateInFacility(facilityId, colocationId, input);
    this.audit('updated', record);
    const [zoneCount, contactCounts] = await Promise.all([
      this.zoneCount(colocationId),
      ColocationRecord.contactCounts([colocationId]),
    ]);
    return ColocationPresenter.toResponse(record, zoneCount, contactCounts.get(colocationId) ?? 0);
  }

  async delete(facilityId: string, colocationId: string): Promise<void> {
    this.contextService.requireInstanceOperator();
    const record = await ColocationRecord.deleteGuarded(facilityId, colocationId);
    this.audit('deleted', record);
  }

  async listZones(
    facilityId: string,
    colocationId: string,
    query: ColocationZoneListQuery,
  ): Promise<ColocationZoneListResponse> {
    await ColocationRecord.findInFacilityOrThrow(facilityId, colocationId);
    return ZoneRecord.listPaginatedInColocation(colocationId, query);
  }

  async attachZone(facilityId: string, colocationId: string, input: AttachColocationZoneRequest): Promise<void> {
    this.contextService.requireInstanceOperator();
    const zone = await ActiveRecordRegistry.transaction(async (tx) => {
      await lockColocationZoneWrites(tx, colocationId);
      await lockZoneAttachment(tx, input.zoneId);
      await ColocationRecord.findInFacilityOrThrow(facilityId, colocationId, tx);
      const zone = await ZoneRecord.findActiveById(input.zoneId, { tx });
      if (!zone) throw new NotFoundException('Zone not found');
      if (zone.data.colocationId === colocationId) return null;

      // A link to a soft-deleted colocation is dangling, not an attachment, so it never demands confirmMove.
      if (zone.data.colocationId != null && !input.confirmMove) {
        const current = await ColocationRecord.findLiveSiteById(zone.data.colocationId, tx);
        if (current) throw new ConflictException(moveConflict(current));
      }

      await zone.setColocation(colocationId).save({ tx });
      return zone;
    });
    if (zone) this.auditZone('attached to', zone, colocationId);
  }

  async detachZone(facilityId: string, colocationId: string, zoneId: string): Promise<void> {
    this.contextService.requireInstanceOperator();
    const zone = await ActiveRecordRegistry.transaction(async (tx) => {
      await lockColocationZoneWrites(tx, colocationId);
      await lockZoneAttachment(tx, zoneId);
      await ColocationRecord.findInFacilityOrThrow(facilityId, colocationId, tx);
      const zone: ZoneRecord | null = await ZoneRecord.findOne(
        { where: { id: zoneId, colocationId, deletedAt: null } },
        { tx },
      );
      if (!zone) throw new NotFoundException('Zone not attached to this colocation');
      await zone.setColocation(null).save({ tx });
      return zone;
    });
    this.auditZone('detached from', zone, colocationId);
  }

  private async zoneCount(colocationId: string): Promise<number> {
    const counts = await ZoneRecord.countByColocationIds([colocationId]);
    return counts.get(colocationId) ?? 0;
  }

  private audit(verb: 'created' | 'updated' | 'deleted', record: ColocationRecord): void {
    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `Colocation ${verb}: ${record.data.id} in facility ${record.data.facility.id} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );
  }

  private auditZone(verb: 'attached to' | 'detached from', zone: ZoneRecord, colocationId: string): void {
    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `Zone ${zone.data.id} ${verb} colocation ${colocationId} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );
  }
}
