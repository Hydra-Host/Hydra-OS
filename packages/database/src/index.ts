import { PrismaPg } from '@prisma/adapter-pg';
import { FEED_SIDE_PATTERN } from '@repo/utils/feed-side';
import { isRecord } from '@repo/utils/type-guards';
import {
  JobType,
  LifecycleJobPhase,
  Prisma,
  PrismaClient,
  UserKind,
  ZoneEastWestNetworkType,
  ZoneInfinibandPartitionManager,
  type IpamRole,
  type LifecycleJob,
  type PrefixStatus,
  type Zone,
} from '../generated/js/client.js';
import type { AdvancedFilterFieldConfig } from './pagination/paginate.js';

export * from '../generated/js/client.js';
export { PrismaPg };

/** Days an "EventLog" row stays. For any role but a superuser the database guard refuses to delete a younger one; a
 *  superuser is exempt, and a table owner can lift the guard by disabling its triggers. */
export const EVENT_LOG_RETENTION_FLOOR_DAYS = 365;

export interface CreatePrismaClientOptions {
  connectionString: string;
  log?: Prisma.PrismaClientOptions['log'];
}

export const createPrismaClientOptions = ({ connectionString, log }: CreatePrismaClientOptions) => ({
  adapter: new PrismaPg({ connectionString }),
  ...(log ? { log } : {}),
});

export const createPrismaClient = (options: CreatePrismaClientOptions): PrismaClient =>
  new PrismaClient(createPrismaClientOptions(options));

export const humanUserWhere = { kind: UserKind.Human } satisfies Prisma.UserWhereInput;

// The hub holds a provision until the zone's east-west fabric has written its partition. No plugin deferred it, and
// only a zone whose InfiniBand partitions brokkr manages holds one, so an older deferral elsewhere never matches.
export const fabricHoldZoneWhere = {
  eastWestNetworkType: ZoneEastWestNetworkType.INFINIBAND,
  infinibandPartitionManager: ZoneInfinibandPartitionManager.BROKKR,
} satisfies Prisma.ZoneWhereInput;

export const fabricHoldWhere = {
  phase: LifecycleJobPhase.DEFERRED,
  deferredBy: null,
  jobType: JobType.Provision,
  device: { zone: fabricHoldZoneWhere },
} satisfies Prisma.LifecycleJobWhereInput;

export function isBrokkrInfinibandZone(
  zone: Pick<Zone, 'eastWestNetworkType' | 'infinibandPartitionManager'> | null | undefined,
): boolean {
  return (
    zone?.eastWestNetworkType === fabricHoldZoneWhere.eastWestNetworkType &&
    zone.infinibandPartitionManager === fabricHoldZoneWhere.infinibandPartitionManager
  );
}

export function isFabricHold(
  job: Pick<LifecycleJob, 'phase' | 'deferredBy' | 'jobType'>,
  zone: Pick<Zone, 'eastWestNetworkType' | 'infinibandPartitionManager'> | null | undefined,
): boolean {
  return (
    job.phase === fabricHoldWhere.phase &&
    job.deferredBy === null &&
    job.jobType === fabricHoldWhere.jobType &&
    isBrokkrInfinibandZone(zone)
  );
}

const SERIALIZATION_PG_CODES = new Set(['40001', '40P01']);

// serialization failure, deadlock and lock timeout: the transient states a caller may retry
export const RETRYABLE_SQLSTATES = new Set(['40001', '40P01', '55P03']);

// The pg driver adapter nests the SQLSTATE under driverAdapterError; `code` is the pre-adapter shape.
export function postgresErrorCode(meta: unknown): string | null {
  if (!isRecord(meta)) return null;
  const adapterError = meta.driverAdapterError;
  if (isRecord(adapterError) && isRecord(adapterError.cause)) {
    if (typeof adapterError.cause.originalCode === 'string') return adapterError.cause.originalCode;
    if (typeof adapterError.cause.code === 'string') return adapterError.cause.code;
  }
  return typeof meta.code === 'string' ? meta.code : null;
}

// A COMMIT-time conflict is thrown as the bare adapter error (not wrapped in PrismaClientKnownRequestError).
function isSerializationCause(cause: unknown): boolean {
  if (!isRecord(cause)) return false;
  if (cause.kind === 'TransactionWriteConflict') return true;
  const code = typeof cause.originalCode === 'string' ? cause.originalCode : cause.code;
  return typeof code === 'string' && SERIALIZATION_PG_CODES.has(code);
}

export function isSerializationConflict(error: unknown): boolean {
  if (isRecord(error) && error.name === 'DriverAdapterError') return isSerializationCause(error.cause);
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === 'P2034') return true;
  if (
    isRecord(error.meta) &&
    isRecord(error.meta.driverAdapterError) &&
    isSerializationCause(error.meta.driverAdapterError.cause)
  ) {
    return true;
  }
  const pgCode = postgresErrorCode(error.meta);
  return pgCode !== null && SERIALIZATION_PG_CODES.has(pgCode);
}

export async function retrySerializationConflicts<T>(run: () => Promise<T>, maxAttempts = 5): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= maxAttempts || !isSerializationConflict(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 25 * 2 ** (attempt - 1)));
    }
  }
}

/** Prisma's unique-constraint failure (P2002): the race-safe signal behind every "already exists" 409. */
export const isUniqueViolation = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

/** Partial unique index on active, non-blank deployment nicknames per organization, case-insensitive (raw-SQL migration). */
export const DEPLOYMENT_ACTIVE_NICKNAME_INDEX = 'Deployment_customerId_nickname_active_key';

// The index's own expression, lower(nickname) = lower(trimmed name); raw because Prisma renders insensitive equality
// as an unescaped ILIKE, where % _ and \ are pattern characters.
export async function isDeploymentNicknameTaken(
  client: Pick<PrismaClient, '$queryRaw'>,
  args: { customerId: string; nickname: string; exceptDeploymentId?: string },
): Promise<boolean> {
  const nickname = args.nickname.trim();
  if (!nickname) return false;
  const except = args.exceptDeploymentId ? Prisma.sql`AND id <> ${args.exceptDeploymentId}` : Prisma.empty;
  const rows = await client.$queryRaw<Array<{ taken: boolean }>>(Prisma.sql`
    SELECT EXISTS (
      SELECT 1 FROM "Deployment"
      WHERE "customerId" = ${args.customerId} AND "endDate" IS NULL AND lower(nickname) = lower(${nickname}) ${except}
    ) AS taken
  `);
  return rows[0]?.taken === true;
}

/** A P2002 raised by the named index. adapter-pg names a raw-SQL index only in the driver message, never in meta.target. */
export function isUniqueViolationOf(error: unknown, indexName: string): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;
  const meta: unknown = error.meta;
  if (!isRecord(meta)) return false;
  if (typeof meta.target === 'string' && meta.target === indexName) return true;
  const adapterError = meta.driverAdapterError;
  if (!isRecord(adapterError) || !isRecord(adapterError.cause)) return false;
  const message = adapterError.cause.originalMessage;
  return typeof message === 'string' && message.includes(`"${indexName}"`);
}

/** Prisma's connectivity codes plus the raw socket codes adapter-pg rethrows unmapped (e.g. a resolver's EAI_AGAIN). */
export const DATABASE_UNREACHABLE_CODES: readonly string[] = [
  'P1001',
  'P1008',
  'P1017',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
];

/** Distinct circuits per provider network: a circuit with both sides on one network counts once. */
export async function providerNetworkCircuitCounts(
  client: Pick<PrismaClient, 'circuitTermination'>,
  networkIds: string[],
  circuitWhere: Prisma.CircuitWhereInput = {},
): Promise<Map<string, number>> {
  if (networkIds.length === 0) return new Map();
  const pairs = await client.circuitTermination.groupBy({
    by: ['providerNetworkId', 'circuitId'],
    where: { providerNetworkId: { in: networkIds }, deletedAt: null, circuit: circuitWhere },
  });
  const counts = new Map<string, number>();
  for (const { providerNetworkId } of pairs) {
    if (providerNetworkId) counts.set(providerNetworkId, (counts.get(providerNetworkId) ?? 0) + 1);
  }
  return counts;
}

export const PROVIDER_NETWORK_ADVANCED_FILTERS = {
  provider: { prismaField: 'provider.name', type: 'string' },
} satisfies Record<string, AdvancedFilterFieldConfig>;

/** Each side lands in one zone or on one network, so a zone and a network filter must match separate terminations. */
export function circuitTerminationFilters({
  zoneId,
  providerNetworkId,
}: {
  zoneId?: string;
  providerNetworkId?: string;
}): Prisma.CircuitWhereInput[] {
  return [
    ...(zoneId ? [{ terminations: { some: { zoneId, deletedAt: null } } }] : []),
    ...(providerNetworkId ? [{ terminations: { some: { providerNetworkId, deletedAt: null } } }] : []),
  ];
}

/** `ip` falls inside range `r`: same tenant and VRF, between the bounds; host() strips masks so hosts compare plainly. */
export const ADDRESS_IN_RANGE = Prisma.sql`ip."organizationId" = r."organizationId"
  AND ip."vrfId" IS NOT DISTINCT FROM r."vrfId"
  AND host(ip.address)::inet BETWEEN host(r.start)::inet AND host(r."end")::inet`;

/** One row per termination: its port and device, or a live circuit side (circuit, side, zone); port columns are null
 * when the port is gone. One LEFT JOIN per `CableTerminationType` member (cable.prisma): a new member needs its own. */
export const CABLE_ENDS = Prisma.sql`(
  SELECT t."cableId", t."cableSide", t."terminationType", t."terminationId",
    COALESCE(i.name, cp.name, csp.name, pp.name, po.name, fp.name, rp.name, 'Side ' || ctm."termSide") AS "portName",
    COALESCE(i."deviceId", cp."deviceId", csp."deviceId", pp."deviceId", po."deviceId", fp."deviceId", rp."deviceId") AS "deviceId",
    ctm."circuitId", ctm."termSide" AS "circuitTermSide", ctm."zoneId" AS "circuitZoneId",
    i.type AS "interfaceType",
    i."deletedAt" AS "interfaceDeletedAt"
  FROM "CableTermination" t
  LEFT JOIN "Interface" i ON t."terminationType" = 'INTERFACE' AND i.id = t."terminationId"
  LEFT JOIN "ConsolePort" cp ON t."terminationType" = 'CONSOLE_PORT' AND cp.id = t."terminationId"
  LEFT JOIN "ConsoleServerPort" csp ON t."terminationType" = 'CONSOLE_SERVER_PORT' AND csp.id = t."terminationId"
  LEFT JOIN "PowerPort" pp ON t."terminationType" = 'POWER_PORT' AND pp.id = t."terminationId"
  LEFT JOIN "PowerOutlet" po ON t."terminationType" = 'POWER_OUTLET' AND po.id = t."terminationId"
  LEFT JOIN "FrontPort" fp ON t."terminationType" = 'FRONT_PORT' AND fp.id = t."terminationId"
  LEFT JOIN "RearPort" rp ON t."terminationType" = 'REAR_PORT' AND rp.id = t."terminationId"
  LEFT JOIN "CircuitTermination" ctm ON t."terminationType" = 'CIRCUIT_TERMINATION' AND ctm.id = t."terminationId"
    AND ctm."deletedAt" IS NULL
)`;

/** Live cables whose every live end is the supplier's, as in `CableRecord.cableOwnedBy` (gone port or NULL owner:
 * not owned); `null` is the admin scope. */
export function ownedCableIds(supplierId: string | null): Prisma.Sql {
  if (supplierId === null) return Prisma.sql`SELECT id AS "cableId" FROM "Cable" WHERE "deletedAt" IS NULL`;
  return Prisma.sql`
    SELECT e."cableId" FROM ${CABLE_ENDS} e
    JOIN "Cable" c ON c.id = e."cableId" AND c."deletedAt" IS NULL
    LEFT JOIN "Device" d ON d.id = e."deviceId"
    LEFT JOIN "Circuit" circ ON circ.id = e."circuitId"
    WHERE COALESCE(e."deviceId", e."circuitId") IS NOT NULL
    GROUP BY e."cableId"
    HAVING bool_and(COALESCE(d."supplierId", circ."organizationId") IS NOT DISTINCT FROM ${supplierId})
  `;
}

// Feed side: "Feed A" / "Feed B" in a label, the pattern `feedSideFromText` uses; outlets fall back to the inlet
// that feeds them, power ports to the outlet across their oldest live cable (a port may carry several).
const FEED_SIDE_SQL_PATTERN = Prisma.raw(String.raw`'\m${FEED_SIDE_PATTERN}\M'`);
const labelFeedSide = (label: Prisma.Sql) =>
  Prisma.sql`upper(substring(lower(${label}) from ${FEED_SIDE_SQL_PATTERN}))`;

// A closed set of literals keeps `Prisma.raw` away from caller-built strings.
type FeedSideAlias = 'o' | 'p';

const aliasColumn = (alias: FeedSideAlias, column: string) => Prisma.raw(`${alias}."${column}"`);

export const outletFeedSideSql = (outlet: FeedSideAlias) => Prisma.sql`COALESCE(
  ${labelFeedSide(aliasColumn(outlet, 'description'))},
  (SELECT ${labelFeedSide(Prisma.sql`inlet."description"`)} FROM "PowerPort" inlet
    WHERE inlet."id" = ${aliasColumn(outlet, 'powerPortId')})
)`;

/** `outletScope` joins onto outlet `o` to pin the far end, e.g. to the caller's supplier. */
export const powerPortFeedSideSql = (
  port: FeedSideAlias,
  outletScope: Prisma.Sql = Prisma.empty,
) => Prisma.sql`COALESCE(
  ${labelFeedSide(aliasColumn(port, 'description'))},
  (SELECT ${outletFeedSideSql('o')} FROM "CableTermination" ct
    JOIN "Cable" cab ON cab."id" = ct."cableId" AND cab."deletedAt" IS NULL
    JOIN "CableTermination" far ON far."cableId" = ct."cableId" AND far."id" <> ct."id"
      AND far."terminationType" = 'POWER_OUTLET'::"CableTerminationType"
    JOIN "PowerOutlet" o ON o."id" = far."terminationId"${outletScope}
    WHERE ct."terminationType" = 'POWER_PORT'::"CableTerminationType" AND ct."terminationId" = ${aliasColumn(port, 'id')}
    ORDER BY cab."createdAt", ct."id" LIMIT 1)
)`;

export interface PrefixTreeScope {
  /** `null` is the admin scope. */
  organizationId: string | null;
  vrfId?: string;
  zoneId?: string;
  /** Limits the rows to this prefix and everything inside it, in its VRF. */
  rootId?: string;
}

export interface PrefixTreeRow {
  id: string;
  prefix: string;
  status: PrefixStatus;
  role: IpamRole | null;
  organizationId: string;
  vrfId: string | null;
  vrfName: string | null;
  zoneId: string | null;
  zoneName: string | null;
  parentId: string | null;
  usedCount: number;
}

/** Live prefixes in scope with their closest containing prefix (by CIDR, not `parentId`, which real data leaves unset). */
export function prefixTreeRowsSql({ organizationId, vrfId, zoneId, rootId }: PrefixTreeScope): Prisma.Sql {
  const scope = [
    Prisma.sql`p."deletedAt" IS NULL`,
    ...(organizationId === null ? [] : [Prisma.sql`p."organizationId" = ${organizationId}`]),
    ...(vrfId ? [Prisma.sql`p."vrfId" = ${vrfId}`] : []),
    ...(zoneId ? [Prisma.sql`p."zoneId" = ${zoneId}`] : []),
    ...(rootId
      ? [
          Prisma.sql`EXISTS (
            SELECT 1 FROM "Prefix" r
            WHERE r.id = ${rootId}
              AND r."organizationId" = p."organizationId"
              AND r."vrfId" IS NOT DISTINCT FROM p."vrfId"
              AND p.prefix <<= r.prefix
          )`,
        ]
      : []),
  ];
  return Prisma.sql`
    SELECT
      p.id,
      p.prefix::text AS prefix,
      p.status,
      p.role,
      p."organizationId",
      p."vrfId",
      v.name AS "vrfName",
      p."zoneId",
      z.name AS "zoneName",
      (
        SELECT c.id FROM "Prefix" c
        WHERE c."organizationId" = p."organizationId"
          AND c."deletedAt" IS NULL
          AND c."vrfId" IS NOT DISTINCT FROM p."vrfId"
          AND c.prefix >> p.prefix
        ORDER BY masklen(c.prefix) DESC
        LIMIT 1
      ) AS "parentId",
      (
        SELECT count(*)::int FROM "IpAddress" ip
        WHERE ip."organizationId" = p."organizationId"
          AND ip."deletedAt" IS NULL
          AND ip."vrfId" IS NOT DISTINCT FROM p."vrfId"
          AND host(ip.address)::inet <<= p.prefix
      ) AS "usedCount"
    FROM "Prefix" p
    LEFT JOIN "Vrf" v ON v.id = p."vrfId"
    LEFT JOIN "Zone" z ON z.id = p."zoneId"
    WHERE ${Prisma.join(scope, ' AND ')}
    ORDER BY p.prefix`;
}
