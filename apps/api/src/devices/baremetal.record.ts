import { ConflictException, HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import {
  ActiveRecordRegistry,
  createActiveRecord,
  parsePersistedRow,
  TenantContextRequiredError,
} from '@repo/active-record';
import type {
  CommissionServerRequest,
  OperatorServer,
  ServersQuery,
  UpdateListingRequest,
  UpdateServerInfoRequest,
} from '@repo/api-client';
import {
  DeviceRole,
  DeviceStatus,
  DeviceTestRun,
  DeviceTestStatus,
  DeviceTestType,
  IpxeBuildTarget,
  JobStatus,
  JobType,
  Prisma,
  ServerLifecycleStatus,
  ServerPowerStatus,
  TagObjectType,
  TeeCapability,
} from '@repo/database';
import type { PaginatedResult, PaginationQuery } from '@repo/database/pagination';
import { buildPaginatedResponse, paginateQuery } from '@repo/database/pagination';
import {
  attachDevicePrimaryIps,
  attachLatestHealthRuns,
  deviceCoreInclude,
  DeviceCoreRowSchema,
  deviceListWhere,
  DeviceSpecColumnsSchema,
  type DiagnosticLogsFilterValue,
  hardwareSummaryInclude,
  isDiagnosticLogsFilterValue,
  loadDeviceIdsByDiagnosticLogsState,
  narrowsByDeviceFilters,
  type PrimaryIpSlotFks,
  ServerSpecHelper,
  withoutPrimaryIpSlots,
} from '@repo/device-domain';
import { TagAssignmentRepository } from '@repo/tags';
import { isIP } from 'node:net';
import { buildDeviceCorePatch, checkDeviceCoreUpdate, type DeviceCoreChange } from 'src/common/device-core-patch.util';
import { devicesPaginationConfig, operatorServersPaginationConfig } from 'src/devices/baremetal.pagination';
import { settleDispatchedJob } from 'src/utils/settle-commission-job';
import { z } from 'zod';

const baremetalAggregateInclude = {
  ...deviceCoreInclude,
  supplier: true,
  server: {
    include: {
      liveLayer: { select: { slug: true } },
      deployments: {
        where: { endDate: null },
        include: {
          deployer: true,
          customer: true,
          reservation: { include: { reservationInvite: true } },
        },
      },
      serversInReservationInvite: {
        where: {
          reservationInvite: {
            dateAccepted: null,
            dateDeleted: null,
            dateExpires: { gt: new Date() },
          },
        },
        include: {
          reservationInvite: { include: { inviteeOrganization: true } },
        },
      },
    },
  },
  interfaces: {
    where: { deletedAt: null },
    include: {
      ipAddresses: {
        where: { deletedAt: null },
        include: { natOutside: { where: { deletedAt: null }, select: { address: true } } },
      },
    },
    orderBy: { name: 'asc' as const },
  },
  ...hardwareSummaryInclude,
} satisfies Prisma.DeviceInclude;

type ServerInclude = NonNullable<typeof baremetalAggregateInclude.server.include>;
type DeploymentWithRelations = Prisma.DeploymentGetPayload<{
  include: NonNullable<ServerInclude['deployments']>['include'];
}>;
type ServersInReservationInviteWithRelations = Prisma.ServersInReservationInviteGetPayload<{
  include: NonNullable<ServerInclude['serversInReservationInvite']>['include'];
}>;
type SupplierPayload = Prisma.OrganizationGetPayload<Record<string, never>>;
type InterfaceWithRelations = Prisma.InterfaceGetPayload<{
  include: { ipAddresses: true };
}>;

export const BaremetalPersistenceSchema = DeviceSpecColumnsSchema.merge(DeviceCoreRowSchema).extend({
  server: z.object({
    id: z.string(),
    lifecycleStatus: z.nativeEnum(ServerLifecycleStatus),
    updatedAt: z.date(),
    powerStatus: z.nativeEnum(ServerPowerStatus).nullable(),
    ipxeBuildTarget: z.nativeEnum(IpxeBuildTarget).nullable(),
    liveLayer: z.object({ slug: z.string() }).nullable(),
    ipxeBuildVersion: z.string().nullable(),
    purgeTtys: z.boolean().nullable(),
    storageLayouts: z.unknown(),
    netplanOverride: z.string().nullable(),
    vpcCapable: z.boolean().nullable(),
    teeEnabled: z.boolean(),
    teeCapable: z.nativeEnum(TeeCapability),
    ecoMode: z.boolean(),

    hourlyPrice: z.unknown().nullable(),
    floorHourlyPrice: z.unknown().nullable(),
    isListed: z.boolean(),
    isInterruptible: z.boolean(),

    deployments: z.array(z.custom<DeploymentWithRelations>()),
    serversInReservationInvite: z.array(z.custom<ServersInReservationInviteWithRelations>()),
  }),

  supplier: z.custom<SupplierPayload>().nullable(),
  interfaces: z.array(z.custom<InterfaceWithRelations>()),
  deviceTestRuns: z.array(z.custom<DeviceTestRun>()).optional(),
});

type _RawBaremetalAggregate = Prisma.DeviceGetPayload<{ include: typeof baremetalAggregateInclude }>;
export type BaremetalAggregate = Omit<_RawBaremetalAggregate, 'server'> & {
  server: NonNullable<_RawBaremetalAggregate['server']>;
  deviceTestRuns?: DeviceTestRun[];
};

type HealthValue = 'Healthy' | 'Unhealthy';

const VALID_GPU_COUNT_OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte']);
const GPU_COUNT_COMPARISONS: Record<string, string> = {
  neq: '<>',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
};

export function escapeIlikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export function ipSearchPattern(value: string): { exact: true; value: string } | { exact: false; pattern: string } {
  if (isIP(value) !== 0) return { exact: true, value };
  return { exact: false, pattern: `%${escapeIlikePattern(value)}%` };
}

export function looksLikeIpSearch(value: string): boolean {
  return value.includes('.') || value.includes(':') || /^\d+$/.test(value);
}

/** One text[] bind — Prisma.join() per IN-list hits PG's 65535-param ceiling. */
function deviceIdArraySql(ids: string[]) {
  return Prisma.sql`${ids}::text[]`;
}

export function parseIpSortDirection(sort: unknown): 'asc' | 'desc' | undefined {
  if (typeof sort !== 'string' || sort.length === 0) return undefined;
  const first = sort.split(',')[0]?.trim() ?? '';
  const colon = first.indexOf(':');
  const field = colon === -1 ? first : first.slice(0, colon);
  if (field !== 'ip' && field !== 'ipv4') return undefined;
  const dir = colon === -1 ? '' : first.slice(colon + 1);
  return dir === 'desc' ? 'desc' : 'asc';
}

export function parseGpuModelSortDirection(sort: unknown): 'asc' | 'desc' | undefined {
  if (typeof sort !== 'string' || sort.length === 0) return undefined;
  const first = sort.split(',')[0]?.trim() ?? '';
  const colon = first.indexOf(':');
  const field = colon === -1 ? first : first.slice(0, colon);
  if (field !== 'gpuModel' && field !== 'gpu' && field !== 'cpu') return undefined;
  const dir = colon === -1 ? '' : first.slice(colon + 1);
  return dir === 'desc' ? 'desc' : 'asc';
}

const operatorServerSelect = {
  id: true,
  name: true,
  zone: { select: { name: true } },
  gpus: { select: { model: true }, orderBy: { index: 'asc' } },
} satisfies Prisma.DeviceSelect;

const OperatorServerRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  zone: z.object({ name: z.string() }).nullable(),
  gpus: z.array(z.object({ model: z.string() })),
});

function toOperatorServer(row: z.infer<typeof OperatorServerRowSchema>): OperatorServer {
  return {
    id: row.id,
    name: row.name,
    zoneName: row.zone?.name ?? null,
    gpuModel: row.gpus[0]?.model ?? null,
    gpuCount: row.gpus.length,
  };
}

/** Fleet Stage sentinel: every Device.status (suppresses default ACTIVE baseline). */
export const DEVICE_STATUS_ALL_OPTION = 'All';

const DEVICE_STATUS_BY_UPPER = new Map<string, DeviceStatus>(
  Object.values(DeviceStatus).map((v) => [v.toUpperCase(), v]),
);

export class BaremetalRecord extends createActiveRecord(BaremetalPersistenceSchema, 'device', {
  tenantField: 'supplierId',
  extension: { relationName: 'server' },
  discriminator: { role: DeviceRole.Server },
  softDeleteField: 'deletedAt',
  include: baremetalAggregateInclude,
  actions: {
    read: 'device:read',
    updateNickname: 'device:update',
    updateListing: 'device:update',
    decommission: 'device:delete',
  },
}) {
  static async findByDeviceId(
    deviceId: string,
    opts?: { tx?: Prisma.TransactionClient; includeDeleted?: boolean },
  ): Promise<BaremetalRecord | null> {
    this.requireAction('read');
    return this.findById(deviceId, opts);
  }

  /** The detail read, with the latest health run that `ServerSpecHelper.isHealthy` reads, as the list attaches it. */
  static async findDetailByDeviceId(deviceId: string): Promise<BaremetalRecord | null> {
    const record = await BaremetalRecord.findByDeviceId(deviceId, { includeDeleted: true });
    if (record) await BaremetalRecord.hydrate([record.data]);
    return record;
  }

  /** Attaches the latest health run every presented read needs; `save()` re-parses the row and drops it. */
  static async hydrate(devices: Readonly<BaremetalAggregate>[]): Promise<void> {
    await attachLatestHealthRuns(devices);
  }

  static async findByDeviceIdOrThrow(
    deviceId: string,
    opts?: { tx?: Prisma.TransactionClient; includeDeleted?: boolean },
  ): Promise<BaremetalRecord> {
    const record = await BaremetalRecord.findByDeviceId(deviceId, opts);
    if (!record) throw new NotFoundException('Device not found');
    return record;
  }

  // Cross-tenant by intent (saga/billing paths run without a request context); the returned Server.id string carries no tenant-leak risk.
  static async serverIdByDeviceId(deviceId: string): Promise<string | null> {
    const row = await ActiveRecordRegistry.client.server.findUnique({
      where: { deviceId },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  static async serverIdByDeviceIdOrThrow(deviceId: string): Promise<string> {
    const id = await BaremetalRecord.serverIdByDeviceId(deviceId);
    if (!id) throw new NotFoundException('Server not found');
    return id;
  }

  get data(): Readonly<BaremetalAggregate> {
    return super.data as unknown as Readonly<BaremetalAggregate>;
  }

  get serverId(): string {
    return this.data.server.id;
  }

  setEcoMode(value: boolean): this {
    return this.set({ server: { ecoMode: value } });
  }

  setTeeEnabled(value: boolean): this {
    return this.set({ server: { teeEnabled: value } });
  }

  setVpcCapable(value: boolean | null): this {
    return this.set({ server: { vpcCapable: value } });
  }

  setNetplanOverride(yaml: string | null): this {
    return this.set({ server: { netplanOverride: yaml } });
  }

  setStorageLayouts(layouts: Prisma.InputJsonValue): this {
    return this.set({ server: { storageLayouts: layouts } });
  }

  get isListable(): boolean {
    return Boolean(this.data.server.hourlyPrice && this.data.server.isListed);
  }

  updateListing(updateFields: UpdateListingRequest): this {
    const floorPrice = updateFields.floorHourlyPrice ?? this.data.server.floorHourlyPrice ?? updateFields.hourlyPrice;
    const floorDecimal = new Prisma.Decimal(Number(floorPrice));
    const onDemandDecimal = new Prisma.Decimal(updateFields.hourlyPrice);
    if (floorDecimal.greaterThan(onDemandDecimal)) {
      throw new HttpException('Floor price cannot be greater than on demand price', HttpStatus.BAD_REQUEST);
    }
    return this.set({
      server: {
        hourlyPrice: onDemandDecimal,
        floorHourlyPrice: floorDecimal,
        isListed: updateFields.isListed,
        isInterruptible: updateFields.isInterruptibleOnly ?? false,
      },
    });
  }

  unlist(): this {
    return this.set({ server: { isListed: false } });
  }

  decommission(): this {
    return this.set({
      deletedAt: new Date(),
      status: DeviceStatus.MAINTENANCE,
      server: { lifecycleStatus: ServerLifecycleStatus.OFFLINE },
    });
  }

  async applyCoreUpdate(input: UpdateServerInfoRequest, tx?: Prisma.TransactionClient): Promise<DeviceCoreChange> {
    const movesZone = input.zoneId !== undefined && input.zoneId !== this.data.zoneId;
    if (movesZone && ServerSpecHelper.activeDeployment(this.data.server.deployments)) {
      throw new ConflictException('Release the server before moving it to another zone');
    }
    const change = await checkDeviceCoreUpdate(this.data, input, tx);
    this.set(buildDeviceCorePatch(input));
    return change;
  }

  updateNickname(nickname: string): this {
    return this.set(buildDeviceCorePatch({ nickname }));
  }

  static async findOperatorServerPage(query: PaginationQuery): Promise<PaginatedResult<OperatorServer>> {
    const page = await paginateQuery<unknown>(this._unscopedDelegate(), query, operatorServersPaginationConfig, {
      select: operatorServerSelect,
    });
    return { ...page, data: page.data.map((row) => toOperatorServer(OperatorServerRowSchema.parse(row))) };
  }

  static async findPaginated(
    query: ServersQuery,
    opts?: { decommissioned?: boolean },
  ): Promise<PaginatedResult<BaremetalAggregate>> {
    this.requireAction('read');
    const ctx = ActiveRecordRegistry.context;
    if (!ctx) throw new TenantContextRequiredError('device', 'supplierId');
    const supplierId = ctx.organizationId;

    // `status` widened to a display-label string; the location where must not see it.
    const { status: legacyStatus, ...locationQuery } = query;
    const baseWhere: Prisma.DeviceWhereInput = deviceListWhere(locationQuery);

    // Pre-resolve Fleet Stage + Status (and legacy ?status=) out of filters.
    const {
      adjustedFilters: afterStatus,
      deviceStatusValues,
      deviceStatusExclude,
      deviceStatusAll,
      statusValues,
      statusExclude,
    } = BaremetalRecord.extractStatusFilters(query.filters, legacyStatus);

    // Default ACTIVE Fleet Stage unless the caller filters explicitly, picks All, views decommissioned rows (never ACTIVE),
    // or narrows by a location / display-label status filter, so the list keeps matching the per-role count cards.
    if (deviceStatusValues.length > 0 || deviceStatusExclude.length > 0) {
      baseWhere.status = {
        ...(deviceStatusValues.length > 0 ? { in: deviceStatusValues } : {}),
        ...(deviceStatusExclude.length > 0 ? { notIn: deviceStatusExclude } : {}),
      };
    } else if (
      !deviceStatusAll &&
      !opts?.decommissioned &&
      statusValues.length === 0 &&
      statusExclude.length === 0 &&
      !narrowsByDeviceFilters(query)
    ) {
      baseWhere.status = DeviceStatus.ACTIVE;
    }

    // Computed filters (status, isHealthy, diagnosticLogs, gpuCount) resolve to `id IN/NOT IN` constraints Prisma can't
    // express. Positive constraints intersect; exclusions union.
    const { adjustedFilters: afterHealth, healthValues } = BaremetalRecord.extractHealthFilter(afterStatus);
    const { adjustedFilters: afterDiagnostics, diagnosticLogsStates } =
      BaremetalRecord.extractDiagnosticLogsFilter(afterHealth);
    const { adjustedFilters, gpuCountFilters } = BaremetalRecord.extractGpuCountFilter(afterDiagnostics);

    const decommissioned = opts?.decommissioned ?? false;
    const idConstraints: string[][] = [];
    const idExclusions: string[][] = [];

    if (query.tagId?.length) {
      idConstraints.push(
        await new TagAssignmentRepository(ActiveRecordRegistry.client).taggedIds(TagObjectType.DEVICE, query.tagId),
      );
    }
    if (statusValues.length > 0) {
      idConstraints.push(
        await BaremetalRecord.getDeviceIdsForStatusFilter(supplierId, statusValues, { decommissioned }),
      );
    }
    if (statusExclude.length > 0) {
      idExclusions.push(
        await BaremetalRecord.getDeviceIdsForStatusFilter(supplierId, statusExclude, { decommissioned }),
      );
    }
    if (healthValues.length === 1) {
      idConstraints.push(await BaremetalRecord.getDeviceIdsForHealthFilter(supplierId, healthValues[0]));
    }
    if (diagnosticLogsStates.length > 0) {
      idConstraints.push(await loadDeviceIdsByDiagnosticLogsState(diagnosticLogsStates, supplierId));
    }
    if (gpuCountFilters.length > 0) {
      idConstraints.push(
        await BaremetalRecord.getDeviceIdsForGpuCountFilter(supplierId, gpuCountFilters, { decommissioned }),
      );
    }

    let idIn: string[] | undefined;
    let idNotIn: string[] | undefined;
    if (idConstraints.length > 0) {
      const intersected = idConstraints.reduce<Set<string>>(
        (acc, ids, index) => (index === 0 ? new Set(ids) : new Set([...acc].filter((id) => ids.includes(id)))),
        new Set<string>(),
      );
      idIn = Array.from(intersected);
    }
    if (idExclusions.length > 0) {
      const excluded = Array.from(new Set(idExclusions.flat()));
      if (excluded.length > 0) idNotIn = excluded;
    }
    if (idIn !== undefined || idNotIn !== undefined) {
      baseWhere.id = {
        ...(idIn !== undefined ? { in: idIn } : {}),
        ...(idNotIn !== undefined ? { notIn: idNotIn } : {}),
      };
    }

    const searchWhere = await BaremetalRecord.buildSearchWhere(supplierId, query.search, {
      decommissioned: opts?.decommissioned ?? false,
    });
    const where: Prisma.DeviceWhereInput = searchWhere ? { AND: [baseWhere, searchWhere] } : baseWhere;

    return BaremetalRecord.paginateAggregates(
      where,
      { ...query, filters: adjustedFilters, search: undefined },
      { decommissioned },
    );
  }

  private static async paginateAggregates(
    baseWhere: Prisma.DeviceWhereInput,
    query: PaginationQuery,
    opts: { decommissioned: boolean },
  ): Promise<PaginatedResult<BaremetalAggregate>> {
    const where: Prisma.DeviceWhereInput = opts.decommissioned ? { ...baseWhere, deletedAt: { not: null } } : baseWhere;

    const ipDirection = parseIpSortDirection(query.sort);
    if (ipDirection) {
      return BaremetalRecord.paginateByOrderedIds(where, query, opts, (ids, skip, take) =>
        BaremetalRecord.orderDeviceIdsByDisplayIpv4(ids, ipDirection, skip, take),
      );
    }
    const gpuModelDirection = parseGpuModelSortDirection(query.sort);
    if (gpuModelDirection) {
      return BaremetalRecord.paginateByOrderedIds(where, query, opts, (ids, skip, take) =>
        BaremetalRecord.orderDeviceIdsByDisplayGpuModel(ids, gpuModelDirection, skip, take),
      );
    }

    const result = await paginateQuery<BaremetalAggregate>(
      BaremetalRecord.listDelegate(opts.decommissioned),
      query,
      devicesPaginationConfig,
      { where },
    );
    await BaremetalRecord.hydrate(result.data);
    return result;
  }

  /** The list's pagination delegate: the page's primary-IP slots load in one batch, not a nested include per slot. */
  private static listDelegate(includeDeleted: boolean): {
    findMany: (args: object) => Promise<BaremetalAggregate[]>;
    count: (args: object) => Promise<number>;
  } {
    const delegate = this._looseDelegate(undefined, { includeDeleted });
    const { include } = this._withExtensionInclude({}) as { include: Record<string, unknown> };
    const listInclude = withoutPrimaryIpSlots(include);
    return {
      findMany: async (args) => {
        const rows = (await delegate.findMany({ ...args, include: listInclude })) as PrimaryIpSlotFks[];
        await attachDevicePrimaryIps(ActiveRecordRegistry.client, rows);
        return rows.map(
          (row) => parsePersistedRow(BaremetalPersistenceSchema, row, 'device') as unknown as BaremetalAggregate,
        );
      },
      count: async (args) => (await delegate.count(args)) as number,
    };
  }

  /** SQL-order the filtered ids, then hydrate — nested to-many scalars can't live in `sortableFields`. */
  private static async paginateByOrderedIds(
    where: Prisma.DeviceWhereInput,
    query: PaginationQuery,
    opts: { decommissioned: boolean },
    orderPageIds: (ids: string[], skip: number, take: number) => Promise<string[]>,
  ): Promise<PaginatedResult<BaremetalAggregate>> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? devicesPaginationConfig.defaultPageSize ?? 20;
    const skip = (page - 1) * pageSize;

    const idRows = await this._delegate(undefined, { includeDeleted: opts.decommissioned }).findMany({
      where,
      select: { id: true },
    });
    const ids = idRows.map((row) => row.id);
    if (ids.length === 0) {
      return buildPaginatedResponse([], 0, query, devicesPaginationConfig.defaultPageSize);
    }

    const pageIds = await orderPageIds(ids, skip, pageSize);
    if (pageIds.length === 0) {
      return buildPaginatedResponse([], ids.length, query, devicesPaginationConfig.defaultPageSize);
    }

    const rows = await BaremetalRecord.listDelegate(opts.decommissioned).findMany({ where: { id: { in: pageIds } } });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const data: BaremetalAggregate[] = [];
    for (const id of pageIds) {
      const row = byId.get(id);
      if (row) data.push(row);
    }
    await attachLatestHealthRuns(data);
    return buildPaginatedResponse(data, ids.length, query, devicesPaginationConfig.defaultPageSize);
  }

  /** The displayed IPv4 is slot-first, so the slot address outranks the interface MIN(COALESCE(nat, ip)); NAT hosts sort by the public address. */
  private static async orderDeviceIdsByDisplayIpv4(
    ids: string[],
    direction: 'asc' | 'desc',
    skip: number,
    take: number,
  ): Promise<string[]> {
    if (ids.length === 0) return [];
    const idArray = deviceIdArraySql(ids);
    const order = Prisma.raw(direction === 'desc' ? 'DESC' : 'ASC');
    const client = ActiveRecordRegistry.client;
    const rows = await client.$queryRaw<{ id: string }[]>`
      WITH ids AS (SELECT unnest(${idArray}) AS id)
      SELECT d.id
      FROM "Device" d
      LEFT JOIN (
        SELECT i."deviceId", MIN(COALESCE(nat.address, ip.address)) AS sort_ip
        FROM "Interface" i
        JOIN "IpAddress" ip ON ip."interfaceId" = i.id AND ip."deletedAt" IS NULL
        LEFT JOIN "IpAddress" nat ON nat."natInsideId" = ip.id AND nat."deletedAt" IS NULL
        WHERE i."deletedAt" IS NULL
          AND i."mgmtOnly" = false
          AND family(COALESCE(nat.address, ip.address)) = 4
          AND i."deviceId" IN (SELECT id FROM ids)
        GROUP BY i."deviceId"
      ) ips ON ips."deviceId" = d.id
      LEFT JOIN "IpAddress" slot4 ON slot4.id = d."primaryIp4Id" AND slot4."deletedAt" IS NULL
      WHERE d.id IN (SELECT id FROM ids)
      ORDER BY COALESCE(slot4.address, ips.sort_ip) ${order} NULLS LAST, d.name ASC, d.id ASC
      LIMIT ${take} OFFSET ${skip}
    `;
    return rows.map((row) => row.id);
  }

  /** Displayed GPU/CPU name: first Gpu.model by index, else first Cpu.model by socketIndex. */
  private static async orderDeviceIdsByDisplayGpuModel(
    ids: string[],
    direction: 'asc' | 'desc',
    skip: number,
    take: number,
  ): Promise<string[]> {
    if (ids.length === 0) return [];
    const idArray = deviceIdArraySql(ids);
    const order = Prisma.raw(direction === 'desc' ? 'DESC' : 'ASC');
    const client = ActiveRecordRegistry.client;
    const rows = await client.$queryRaw<{ id: string }[]>`
      SELECT d.id
      FROM "Device" d
      WHERE d.id = ANY(${idArray})
      ORDER BY COALESCE(
        (SELECT g.model FROM "Gpu" g WHERE g."deviceId" = d.id ORDER BY g.index ASC LIMIT 1),
        (SELECT c.model FROM "Cpu" c WHERE c."deviceId" = d.id ORDER BY c."socketIndex" ASC LIMIT 1)
      ) ${order} NULLS LAST, d.name ASC, d.id ASC
      LIMIT ${take} OFFSET ${skip}
    `;
    return rows.map((row) => row.id);
  }

  static async getServerFilterOptionsRaw(
    supplierId: string,
    role?: string,
  ): Promise<{
    gpuCounts: number[];
    gpuModels: string[];
    memorySizes: number[];
    statusTuples: Array<{
      rawStatus: string | null;
      deviceRole: DeviceRole | null;
      hasActiveDeployment: boolean;
    }>;
  }> {
    const client = ActiveRecordRegistry.client;

    const roleClause = role
      ? Prisma.sql`d."role" = ${role}::"DeviceRole"`
      : Prisma.sql`d."role" = ${DeviceRole.Server}::"DeviceRole"`;

    type Row = {
      gpu_counts: number[];
      gpu_models: string[];
      memory_sizes: number[];
    };

    // Fleet Stage options are enum-derived in the service; Status options come
    // from statusTuples (display labels, same as admin servers).
    const [direct] = await client.$queryRaw<Row[]>`
      WITH base AS (
        SELECT
          d."id"           AS "id",
          mc."totalSizeMb" AS "memory",
          (SELECT count(*)::int FROM "Gpu" g WHERE g."deviceId" = d."id") AS "gpuCount"
        FROM "Device" d
        LEFT JOIN "MemoryConfig" mc ON mc."deviceId" = d."id"
        WHERE d."supplierId" = ${supplierId}
          AND d."deletedAt" IS NULL
          AND ${roleClause}
      ),
      models AS (
        SELECT DISTINCT g."model" AS gpu_model
        FROM "Gpu" g
        JOIN "Device" d ON d."id" = g."deviceId"
        WHERE d."supplierId" = ${supplierId}
          AND d."deletedAt" IS NULL
          AND ${roleClause}
          AND g."model" IS NOT NULL AND g."model" <> ''
      )
      SELECT
        (SELECT COALESCE(array_agg(DISTINCT "gpuCount")
          FILTER (WHERE "gpuCount" IS NOT NULL AND "gpuCount" > 0), ARRAY[]::int[]) FROM base) AS gpu_counts,
        (SELECT COALESCE(array_agg(gpu_model), ARRAY[]::text[]) FROM models) AS gpu_models,
        (SELECT COALESCE(array_agg(DISTINCT "memory")
          FILTER (WHERE "memory" IS NOT NULL), ARRAY[]::int[]) FROM base) AS memory_sizes
    `;

    type StatusTupleRow = {
      raw_status: string | null;
      device_role: DeviceRole | null;
      has_active_deployment: boolean;
    };

    // Distinct (rawStatus, role, hasActiveDeployment) tuples for deriving displayed Status labels in the service, like admin servers.
    const statusTuples = await client.$queryRaw<StatusTupleRow[]>`
      SELECT DISTINCT
        lower(COALESCE(srv."lifecycleStatus"::text, d."status"::text)) AS raw_status,
        d."role" AS device_role,
        dep."id" IS NOT NULL AS has_active_deployment
      FROM "Device" d
      LEFT JOIN "Server" srv ON srv."deviceId" = d."id"
      LEFT JOIN "Deployment" dep
        ON dep."serverId" = srv."id" AND dep."endDate" IS NULL
      WHERE d."supplierId" = ${supplierId}
        AND d."deletedAt" IS NULL
        AND ${roleClause}
    `;

    return {
      gpuCounts: (direct?.gpu_counts ?? []).map((n) => Number(n)),
      gpuModels: direct?.gpu_models ?? [],
      memorySizes: (direct?.memory_sizes ?? []).map((n) => Number(n)),
      statusTuples: statusTuples.map((row) => ({
        rawStatus: row.raw_status,
        deviceRole: row.device_role,
        hasActiveDeployment: row.has_active_deployment,
      })),
    };
  }

  // Must mirror `ServerSpecHelper.isHealthy`: a device with no completed run is null there, so it matches neither filter value here.
  static async getDeviceIdsForHealthFilter(supplierId: string, healthValue: HealthValue): Promise<string[]> {
    const client = ActiveRecordRegistry.client;

    const rows = await client.$queryRaw<{ id: string }[]>`
      WITH latest_completed AS (
        SELECT DISTINCT ON ("deviceId") "deviceId", "testPassed"
        FROM "DeviceTestRun"
        WHERE "type" IN (
            ${DeviceTestType.GpuValidation}::"DeviceTestType",
            ${DeviceTestType.GpuBurnIn}::"DeviceTestType"
          )
          AND "status" = ${DeviceTestStatus.Completed}::"DeviceTestStatus"
        ORDER BY "deviceId", ("type" = ${DeviceTestType.GpuValidation}::"DeviceTestType") DESC, "endTime" DESC NULLS LAST
      )
      SELECT d."id"
      FROM "Device" d
      LEFT JOIN latest_completed lc ON lc."deviceId" = d."id"
      WHERE d."supplierId" = ${supplierId}
        AND d."deletedAt" IS NULL
        AND (
          (${healthValue} = 'Healthy' AND lc."deviceId" IS NOT NULL AND lc."testPassed" = true)
          OR (${healthValue} = 'Unhealthy' AND lc."deviceId" IS NOT NULL AND lc."testPassed" IS DISTINCT FROM true)
        )
    `;
    return rows.map((r) => r.id);
  }

  // ── Fleet Stage + Status (display label) filters ───────────────────────

  // Parses Fleet Stage + displayed Status (and legacy ?status=) tuples out of the filters, stripping consumed ones.
  static extractStatusFilters(
    filters: unknown,
    legacyStatus?: string,
  ): {
    adjustedFilters: string | undefined;
    deviceStatusValues: DeviceStatus[];
    deviceStatusExclude: DeviceStatus[];
    deviceStatusAll: boolean;
    statusValues: string[];
    statusExclude: string[];
  } {
    if ((typeof filters !== 'string' || filters.length === 0) && !legacyStatus) {
      return {
        adjustedFilters: undefined,
        deviceStatusValues: [],
        deviceStatusExclude: [],
        deviceStatusAll: false,
        statusValues: [],
        statusExclude: [],
      };
    }

    const kept: string[] = [];
    const deviceStatusValues: DeviceStatus[] = [];
    const deviceStatusExclude: DeviceStatus[] = [];
    let deviceStatusAll = false;
    const statusValues: string[] = [];
    const statusExclude: string[] = [];

    if (typeof filters === 'string' && filters.length > 0) {
      for (const tuple of filters.split('|')) {
        const [field, operator, ...rest] = tuple.split(':');
        const value = rest.join(':');
        const isEq = operator === 'eq';
        const isNeq = operator === 'neq';

        if (field === 'deviceStatus') {
          if (isEq && value.toUpperCase() === DEVICE_STATUS_ALL_OPTION.toUpperCase()) {
            deviceStatusAll = true;
            continue;
          }
          if (!isEq && !isNeq) continue;
          const matched = DEVICE_STATUS_BY_UPPER.get(value.toUpperCase());
          if (!matched) continue;
          if (isEq) deviceStatusValues.push(matched);
          else deviceStatusExclude.push(matched);
          continue;
        }

        // Displayed Status label (same field / semantics as admin servers).
        if (field === 'status') {
          if (!isEq && !isNeq) continue;
          if (!value) continue;
          if (isEq) statusValues.push(value);
          else statusExclude.push(value);
          continue;
        }

        kept.push(tuple);
      }
    }

    // Legacy `?status=` — same display-label semantics as filters=status:eq:…
    if (typeof legacyStatus === 'string' && legacyStatus.length > 0) {
      statusValues.push(legacyStatus);
    }

    return {
      adjustedFilters: kept.length > 0 ? kept.join('|') : undefined,
      deviceStatusValues,
      deviceStatusExclude,
      deviceStatusAll,
      statusValues,
      statusExclude,
    };
  }

  // Device-id set whose displayed Status label is in `values`; mirrors ServerSpecHelper.status. No INITCAP (diverges on multi-word labels).
  static async getDeviceIdsForStatusFilter(
    supplierId: string,
    values: string[],
    opts?: { decommissioned?: boolean },
  ): Promise<string[]> {
    if (values.length === 0) return [];

    const softDeleteClause = opts?.decommissioned
      ? Prisma.sql`d."deletedAt" IS NOT NULL`
      : Prisma.sql`d."deletedAt" IS NULL`;

    const client = ActiveRecordRegistry.client;

    // mapStatusToDeploymentStatus mapping (active-deployment branch); Deployment FKs Server.id, so bridge through Server.
    const rows = await client.$queryRaw<{ id: string }[]>`
      WITH device_label AS (
        SELECT
          d."id" AS device_id,
          CASE
            WHEN EXISTS (
              SELECT 1 FROM "Deployment" dep
              INNER JOIN "Server" srv2 ON srv2."id" = dep."serverId"
              WHERE srv2."deviceId" = d."id" AND dep."endDate" IS NULL
            ) THEN
              CASE lower(COALESCE(srv."lifecycleStatus"::text, d."status"::text))
                WHEN 'inventory' THEN 'Queued'
                WHEN 'deprovisioning' THEN 'Deprovisioning'
                WHEN 'failed' THEN 'Failed'
                WHEN 'maintenance' THEN 'Maintenance'
                WHEN 'offline' THEN 'Offline'
                WHEN 'provisioned' THEN 'Provisioned'
                WHEN 'provisioning' THEN 'Provisioning'
                WHEN 'rebooting' THEN 'Rebooting'
                WHEN 'queued' THEN 'Queued'
                ELSE 'Unknown'
              END
            ELSE
              UPPER(SUBSTRING(lower(COALESCE(srv."lifecycleStatus"::text, d."status"::text)) FROM 1 FOR 1)) ||
              SUBSTRING(lower(COALESCE(srv."lifecycleStatus"::text, d."status"::text)) FROM 2)
          END AS label
        FROM "Device" d
        LEFT JOIN "Server" srv ON srv."deviceId" = d."id"
        WHERE d."supplierId" = ${supplierId}
          AND ${softDeleteClause}
          AND d."role" = ${DeviceRole.Server}::"DeviceRole"
      )
      SELECT device_id AS "id"
      FROM device_label
      WHERE label = ANY(${values}::text[])
    `;
    return rows.map((r) => r.id);
  }

  private static extractHealthFilter(filters: unknown): {
    adjustedFilters: string | undefined;
    healthValues: HealthValue[];
  } {
    if (typeof filters !== 'string' || filters.length === 0) {
      return { adjustedFilters: undefined, healthValues: [] };
    }

    const tuples = filters.split('|');
    const kept: string[] = [];
    const healthValues: HealthValue[] = [];

    for (const tuple of tuples) {
      const [field, operator, ...rest] = tuple.split(':');
      const value = rest.join(':');
      if (field === 'isHealthy' && operator === 'eq' && (value === 'Healthy' || value === 'Unhealthy')) {
        healthValues.push(value);
        continue;
      }
      kept.push(tuple);
    }

    return {
      adjustedFilters: kept.length > 0 ? kept.join('|') : undefined,
      healthValues,
    };
  }

  private static extractDiagnosticLogsFilter(filters: string | undefined): {
    adjustedFilters: string | undefined;
    diagnosticLogsStates: DiagnosticLogsFilterValue[];
  } {
    if (typeof filters !== 'string' || filters.length === 0) {
      return { adjustedFilters: filters ?? undefined, diagnosticLogsStates: [] };
    }

    const kept: string[] = [];
    const diagnosticLogsStates: DiagnosticLogsFilterValue[] = [];
    for (const tuple of filters.split('|')) {
      const [field, operator, ...rest] = tuple.split(':');
      const value = rest.join(':');
      if (field === 'diagnosticLogs' && operator === 'eq' && isDiagnosticLogsFilterValue(value)) {
        diagnosticLogsStates.push(value);
        continue;
      }
      kept.push(tuple);
    }

    return { adjustedFilters: kept.length > 0 ? kept.join('|') : undefined, diagnosticLogsStates };
  }

  private static extractGpuCountFilter(filters: string | undefined): {
    adjustedFilters: string | undefined;
    gpuCountFilters: Array<{ operator: string; value: number }>;
  } {
    if (typeof filters !== 'string' || filters.length === 0) {
      return { adjustedFilters: filters ?? undefined, gpuCountFilters: [] };
    }

    const kept: string[] = [];
    const gpuCountFilters: Array<{ operator: string; value: number }> = [];

    for (const tuple of filters.split('|')) {
      const [field, operator, ...rest] = tuple.split(':');
      const raw = rest.join(':');
      if (field === 'gpuCount' && VALID_GPU_COUNT_OPS.has(operator)) {
        const value = Number(raw);
        if (Number.isInteger(value)) {
          gpuCountFilters.push({ operator, value });
          continue;
        }
      }
      kept.push(tuple);
    }

    return { adjustedFilters: kept.length > 0 ? kept.join('|') : undefined, gpuCountFilters };
  }

  static async getDeviceIdsForGpuCountFilter(
    supplierId: string,
    filters: Array<{ operator: string; value: number }>,
    opts?: { decommissioned?: boolean },
  ): Promise<string[]> {
    const eqValues = filters.filter((f) => f.operator === 'eq').map((f) => f.value);
    const comparisons = filters.filter((f) => f.operator !== 'eq');

    const predicates: Prisma.Sql[] = [];
    if (eqValues.length > 0) {
      predicates.push(Prisma.sql`COALESCE(g.cnt, 0) IN (${Prisma.join(eqValues)})`);
    }
    for (const c of comparisons) {
      const op = GPU_COUNT_COMPARISONS[c.operator];
      if (!op) continue;
      predicates.push(Prisma.sql`COALESCE(g.cnt, 0) ${Prisma.raw(op)} ${c.value}`);
    }
    if (predicates.length === 0) return [];
    const predicate = predicates.reduce((acc, p, index) => (index === 0 ? p : Prisma.sql`${acc} AND ${p}`));

    const softDeleteClause = opts?.decommissioned
      ? Prisma.sql`d."deletedAt" IS NOT NULL`
      : Prisma.sql`d."deletedAt" IS NULL`;

    const client = ActiveRecordRegistry.client;
    const rows = await client.$queryRaw<{ id: string }[]>`
      SELECT d."id"
      FROM "Device" d
      LEFT JOIN (
        SELECT "deviceId", count(*)::int AS cnt FROM "Gpu" GROUP BY "deviceId"
      ) g ON g."deviceId" = d."id"
      WHERE d."supplierId" = ${supplierId}
        AND ${softDeleteClause}
        AND (${predicate})
    `;
    return rows.map((r) => r.id);
  }

  private static async buildSearchWhere(
    supplierId: string,
    search: unknown,
    opts?: { decommissioned?: boolean },
  ): Promise<Prisma.DeviceWhereInput | undefined> {
    if (typeof search !== 'string' || search.length === 0) return undefined;
    const contains = { contains: search, mode: Prisma.QueryMode.insensitive } as const;
    return {
      OR: [
        { id: contains },
        { nickname: contains },
        { name: contains },
        // The response's `serial` is systemSerial, falling back to the legacy column; commissioning writes only systemSerial.
        { systemSerial: contains },
        { serial: contains },
        { gpus: { some: { model: contains } } },
        { cpus: { some: { model: contains } } },
        { zone: { is: { name: contains } } },
        { id: { in: await BaremetalRecord.getDeviceIdsForIpSearch(supplierId, search, opts) } },
      ],
    };
  }

  // Raw SQL: Prisma sends `contains` on inet as `inet ILIKE`, which Postgres rejects. Matches the IP column's sources;
  // starts from Device(supplierId) because the leading-wildcard ILIKE can use no index and must not scan all tenants.
  static async getDeviceIdsForIpSearch(
    supplierId: string,
    search: string,
    opts?: { decommissioned?: boolean },
  ): Promise<string[]> {
    if (!looksLikeIpSearch(search)) return [];
    const softDeleteClause = opts?.decommissioned
      ? Prisma.sql`d."deletedAt" IS NOT NULL`
      : Prisma.sql`d."deletedAt" IS NULL`;
    // Prisma cannot `contains` `@db.Inet`; exact IPs use `host()`, partials escaped ILIKE.
    const match = ipSearchPattern(search);
    const insideMatch =
      match.exact === true
        ? Prisma.sql`host(inside."address") = host(${match.value}::inet)`
        : Prisma.sql`inside."address"::text ILIKE ${match.pattern} ESCAPE '\\'`;
    const outsideMatch =
      match.exact === true
        ? Prisma.sql`host(outside."address") = host(${match.value}::inet)`
        : Prisma.sql`outside."address"::text ILIKE ${match.pattern} ESCAPE '\\'`;
    const slotMatch =
      match.exact === true
        ? Prisma.sql`host(slot."address") = host(${match.value}::inet)`
        : Prisma.sql`slot."address"::text ILIKE ${match.pattern} ESCAPE '\\'`;
    const client = ActiveRecordRegistry.client;
    const rows = await client.$queryRaw<{ id: string }[]>`
      SELECT d."id"
      FROM "Device" d
      WHERE d."supplierId" = ${supplierId}
        AND ${softDeleteClause}
        AND (
          EXISTS (
            SELECT 1
            FROM "Interface" i
            JOIN "IpAddress" inside ON inside."interfaceId" = i."id" AND inside."deletedAt" IS NULL
            WHERE i."deviceId" = d."id" AND i."deletedAt" IS NULL AND NOT i."mgmtOnly"
              AND (
                ${insideMatch}
                OR EXISTS (
                  SELECT 1
                  FROM "IpAddress" outside
                  WHERE outside."natInsideId" = inside."id" AND outside."deletedAt" IS NULL
                    AND ${outsideMatch}
                )
              )
          )
          OR EXISTS (
            SELECT 1
            FROM "IpAddress" slot
            WHERE slot."id" IN (d."primaryIp4Id", d."primaryIp6Id") AND slot."deletedAt" IS NULL
              AND ${slotMatch}
          )
        )
    `;
    return rows.map((r) => r.id);
  }

  static async createJob(params: { deviceId: string; jobType: JobType; job: Prisma.JsonValue; status?: JobStatus }) {
    const client = ActiveRecordRegistry.client;
    return client.job.create({
      data: {
        job: params.job,
        jobType: params.jobType,
        status: params.status ?? JobStatus.Completed,
        device: { connect: { id: params.deviceId } },
      },
    });
  }

  static async settleDispatchedJob(jobId: string, status: JobStatus, error?: string | null) {
    return settleDispatchedJob(ActiveRecordRegistry.client, jobId, status, error);
  }

  // IPMI credentials are stripped from the persisted job payload — only needed transiently by the zone controller, and must not survive in the audit log.
  static async createCommissionJob(commissionDTO: CommissionServerRequest, jobId: string) {
    const client = ActiveRecordRegistry.client;
    const ctx = ActiveRecordRegistry.context;
    if (!ctx) throw new TenantContextRequiredError('device', 'supplierId');
    const supplierId = ctx.organizationId;

    return client.$transaction(async (tx) => {
      const device = await tx.device.findUnique({
        where: { id: commissionDTO.id, supplierId, deletedAt: null },
        select: { id: true },
      });

      if (!device) {
        throw new NotFoundException(`Device ${commissionDTO.id} not found`);
      }

      await tx.device.update({
        where: { id: device.id },
        data: { status: DeviceStatus.STAGED },
      });

      const { ipmiLogin: _ipmiLogin, ipmiPassword: _ipmiPassword, ...commissionSafeDTO } = commissionDTO;

      return tx.job.create({
        data: {
          id: jobId,
          job: JSON.stringify({ commission: commissionSafeDTO }),
          jobType: JobType.Commission,
          status: JobStatus.Completed,
          device: { connect: { id: device.id } },
        },
      });
    });
  }
}
