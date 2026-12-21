import { ActiveRecordRegistry, createActiveRecord, type SaveOptions } from '@repo/active-record';
import {
  toZoneAddress,
  ZoneAddressPersistenceSchema,
  type ColocationZone,
  type CreateZoneRequest,
  type Zone,
  type ZoneAddressPersistence,
  type ZoneController,
  type ZoneListItem,
  ZoneApprovalStateSchema,
} from '@repo/api-client';
import type { PaginatedResult, PaginationQuery } from '@repo/database/pagination';
import { paginateQuery } from '@repo/database/pagination';
import { nameSummary, NameSummaryRowSchema, nameSummarySelect } from 'src/common/summary-select';
import { z } from 'zod';
import { colocationZonesPaginationConfig } from './colocation-zones.pagination';

const ZonePersistenceSchema = z.object({
  id: z.string(),
  uuidSuffix: z.string().nullable(),
  internalName: z.string().nullable(),
  name: z.string(),
  organizationId: z.string(),
  regionId: z.string().nullable().optional(),
  colocationId: z.string().nullable().optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
  deletedAt: z.date().nullable(),
  approvalState: ZoneApprovalStateSchema,
  approvedAt: z.date().nullable().optional(),
  approvedById: z.string().nullable().optional(),
  addresses: z.array(ZoneAddressPersistenceSchema).optional(),
  organization: NameSummaryRowSchema.optional(),
  region: NameSummaryRowSchema.nullable().optional(),
  colocation: NameSummaryRowSchema.extend({ facility: NameSummaryRowSchema.nullable() }).nullable().optional(),
  _count: z.object({ contacts: z.number(), devices: z.number().optional(), racks: z.number().optional() }).optional(),
});

export interface ZoneListFilter {
  regionId?: string;
  colocationId?: string;
}

const regionInclude = { region: { select: nameSummarySelect } } as const;

// Scoped like the device and rack lists so the zone's counts equal their totals.
function liveDeviceAndRackCounts() {
  const organizationId = ActiveRecordRegistry.context?.organizationId;
  return {
    devices: { where: { deletedAt: null, supplierId: organizationId } },
    racks: { where: { organizationId, deletedAt: null } },
  };
}

const ColocationZoneRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.date(),
  _count: z.object({ devices: z.number(), racks: z.number() }),
});

const ZoneGroupCountRowSchema = z.object({
  regionId: z.string().nullable().optional(),
  colocationId: z.string().nullable().optional(),
  _count: z.object({ _all: z.number() }),
});

export class ZoneRecord extends createActiveRecord(ZonePersistenceSchema, 'zone', {
  tenantField: 'organizationId',
  actions: {
    read: 'zone:read',
    create: 'zone:create',
    rename: 'zone:update',
    relocate: 'zone:update',
    delete: 'zone:delete',
  },
}) {
  static findAllActive(filter: ZoneListFilter = {}): Promise<ZoneRecord[]> {
    this.requireAction('read');
    return this.findMany({
      where: {
        deletedAt: null,
        ...(filter.regionId ? { regionId: filter.regionId } : {}),
        ...(filter.colocationId ? { colocationId: filter.colocationId } : {}),
      },
      include: {
        ...regionInclude,
        addresses: { where: { deletedAt: null } },
        _count: { select: { contacts: { where: { deletedAt: null } }, ...liveDeviceAndRackCounts() } },
      },
      orderBy: { name: 'asc' },
    });
  }

  static countByRegionIds(regionIds: string[]): Promise<Map<string, number>> {
    return this.countGroupedBy('regionId', regionIds);
  }

  static countByColocationIds(colocationIds: string[]): Promise<Map<string, number>> {
    return this.countGroupedBy('colocationId', colocationIds);
  }

  // Tenant-visible live zones per parent; the org pin comes from `_delegate()`.
  private static async countGroupedBy(field: 'regionId' | 'colocationId', ids: string[]): Promise<Map<string, number>> {
    this.requireAction('read');
    if (ids.length === 0) return new Map();
    const rows = await this._delegate().groupBy({
      by: [field],
      where: { [field]: { in: ids }, deletedAt: null },
      _count: { _all: true },
    });
    const counts = new Map<string, number>();
    for (const row of ZoneGroupCountRowSchema.array().parse(rows)) {
      const key = row[field];
      if (key) counts.set(key, row._count._all);
    }
    return counts;
  }

  static async listPaginatedInColocation(
    colocationId: string,
    query: PaginationQuery,
  ): Promise<PaginatedResult<ColocationZone>> {
    this.requireAction('read');
    const page = await paginateQuery<unknown>(this._delegate(), query, colocationZonesPaginationConfig, {
      where: { colocationId, deletedAt: null },
      select: { id: true, name: true, createdAt: true, _count: { select: liveDeviceAndRackCounts() } },
    });
    const rows = ColocationZoneRowSchema.array().parse(page.data);
    return {
      ...page,
      data: rows.map((row) => ({
        id: row.id,
        name: row.name,
        deviceCount: row._count.devices,
        rackCount: row._count.racks,
        createdAt: row.createdAt,
      })),
    };
  }

  static findActiveById(id: string, opts?: Pick<SaveOptions, 'tx'>): Promise<ZoneRecord | null> {
    this.requireAction('read');
    return this.findOne({ where: { id, deletedAt: null } }, opts);
  }

  static findFullActiveById(id: string): Promise<ZoneRecord | null> {
    this.requireAction('read');
    return this.findOne({
      where: { id, deletedAt: null },
      include: {
        ...regionInclude,
        organization: { select: nameSummarySelect },
        colocation: { select: { ...nameSummarySelect, facility: { select: nameSummarySelect } } },
        addresses: { where: { deletedAt: null } },
        _count: { select: { contacts: { where: { deletedAt: null } } } },
      },
    });
  }

  static fromCreateRequest(dto: CreateZoneRequest, id: string): ZoneRecord {
    this.requireAction('create');
    return ZoneRecord.build({ name: dto.name, id, uuidSuffix: id.slice(-5), approvalState: 'APPROVED' });
  }

  get primaryAddress(): ZoneAddressPersistence | null {
    return this.data.addresses?.find((a) => a.type === 'PRIMARY') ?? null;
  }

  get shippingAddress(): ZoneAddressPersistence | null {
    return this.data.addresses?.find((a) => a.type === 'SHIPPING') ?? null;
  }

  rename(name: string): this {
    return this.set({ name });
  }

  markPending(): this {
    return this.set({ approvalState: 'PENDING' });
  }

  get isPending(): boolean {
    return this.data.approvalState === 'PENDING';
  }

  setColocation(colocationId: string | null): this {
    ZoneRecord.requireAction('relocate');
    return this.set({ colocationId });
  }

  override async delete(opts?: SaveOptions): Promise<void> {
    await this.set({ deletedAt: new Date() }).save(opts);
  }

  get isArchived(): boolean {
    return this.data.deletedAt !== null;
  }

  toResponse(zctrls: ZoneController[] = []): Zone {
    return {
      id: this.data.id,
      name: this.data.name,
      organizationId: this.data.organizationId,
      organization: nameSummary(this.data.organization),
      region: nameSummary(this.data.region ?? null),
      colocation: this.data.colocation
        ? { ...nameSummary(this.data.colocation), facility: nameSummary(this.data.colocation.facility) }
        : null,
      primaryAddress: this.primaryAddress ? toZoneAddress(this.primaryAddress) : null,
      shippingAddress: this.shippingAddress ? toZoneAddress(this.shippingAddress) : null,
      approvalState: this.data.approvalState,
      bridges: zctrls,
      createdAt: this.data.createdAt,
      updatedAt: this.data.updatedAt,
    };
  }

  toListItem(): ZoneListItem {
    return {
      id: this.data.id,
      name: this.data.name,
      organizationId: this.data.organizationId,
      region: nameSummary(this.data.region ?? null),
      primaryAddress: this.primaryAddress ? toZoneAddress(this.primaryAddress) : null,
      contactCount: this.data._count?.contacts ?? 0,
      deviceCount: this.data._count?.devices ?? 0,
      rackCount: this.data._count?.racks ?? 0,
      approvalState: this.data.approvalState,
      createdAt: this.data.createdAt,
    };
  }
}
