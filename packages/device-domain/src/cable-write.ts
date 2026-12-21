import { type CableTerminationType, Prisma } from '@repo/database';
import { groupIdsByType } from './cable-far-end.query';
import { DEVICE_PORT_TABLES, type DevicePortType } from './port-tables';

export interface CableEndRef {
  terminationType: CableTerminationType;
  terminationId: string;
}

const isDevicePort = (end: CableEndRef): end is CableEndRef & { terminationType: DevicePortType } =>
  end.terminationType !== 'CIRCUIT_TERMINATION';

/** A transaction-scoped advisory lock per cable end: two writers on one free port serialize though no row exists
 * to lock yet. Sorted, so crossed pairs can't deadlock. */
export async function lockCableEnds(tx: Prisma.TransactionClient, ends: CableEndRef[]): Promise<void> {
  const keys = [...new Set(ends.map((end) => `cable_termination:${end.terminationType}:${end.terminationId}`))].sort();
  for (const key of keys) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
  }
}

/** Share-locks the devices of the ends, after `lockCableEnds`. `softDeleteDeviceCables` can't see a cable still being
 * created, so this lock makes a writer and a device decommission wait for each other instead. */
export async function lockEndDevices(tx: Prisma.TransactionClient, ends: CableEndRef[]): Promise<void> {
  const ports = ends.filter(isDevicePort);
  if (ports.length === 0) return;
  const devices = Prisma.join(
    ports.map(
      (end) =>
        Prisma.sql`SELECT "deviceId" FROM ${DEVICE_PORT_TABLES[end.terminationType]} WHERE "id" = ${end.terminationId}`,
    ),
    ' UNION ALL ',
  );
  await tx.$queryRaw`SELECT "id" FROM "Device" WHERE "id" IN (${devices}) ORDER BY "id" FOR SHARE`;
}

export interface CableWriteRunner {
  $transaction<R>(run: (tx: Prisma.TransactionClient) => Promise<R>): Promise<R>;
}

/** Runs a cable write in one transaction under the end locks, then the end-device locks: every cable writer goes
 * through here so the lock order matches `softDeleteDeviceCables`. A retryable lost race throws `conflict`. */
export async function withCableEndLocks<T>(
  client: CableWriteRunner,
  ends: CableEndRef[],
  write: (tx: Prisma.TransactionClient) => Promise<T>,
  conflict: () => Error,
): Promise<T> {
  try {
    return await client.$transaction(async (tx) => {
      await lockCableEnds(tx, ends);
      await lockEndDevices(tx, ends);
      return write(tx);
    });
  } catch (error) {
    if (isRetryableCableWriteError(error)) throw conflict();
    throw error;
  }
}

/** Row-locks the cable for a rewire and reports whether it is still live. Call it inside `withCableEndLocks`: the
 * cable is locked after the end devices, the order `softDeleteDeviceCables` takes them in. */
export async function lockLiveCable(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  cableId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "Cable" WHERE "id" = ${cableId} AND "deletedAt" IS NULL FOR UPDATE`;
  return rows.length > 0;
}

/** A live cable end already on one of `ends` with its cable, or null when every port is free. Call it under `withCableEndLocks`. */
export function findHeldCableEnd(
  tx: Pick<Prisma.TransactionClient, 'cableTermination'>,
  ends: CableEndRef[],
): Promise<(CableEndRef & { cable: { id: string; label: string | null } }) | null> {
  return tx.cableTermination.findFirst({
    where: {
      OR: [...groupIdsByType(ends)].map(([terminationType, ids]) => ({ terminationType, terminationId: { in: ids } })),
      cable: { deletedAt: null },
    },
    select: { terminationType: true, terminationId: true, cable: { select: { id: true, label: true } } },
  });
}

/** Every end is live: its port exists on a live device (a live interface), or its circuit side is live. */
export async function cableEndsLive(
  client: Pick<Prisma.TransactionClient, '$queryRaw'>,
  ends: CableEndRef[],
): Promise<boolean> {
  const unique = [...new Map(ends.map((end) => [`${end.terminationType}:${end.terminationId}`, end])).values()];
  if (unique.length === 0) return true;
  const live = Prisma.join(
    unique.map((end) => {
      if (!isDevicePort(end)) {
        return Prisma.sql`SELECT "id" FROM "CircuitTermination" WHERE "id" = ${end.terminationId} AND "deletedAt" IS NULL`;
      }
      const liveInterface = end.terminationType === 'INTERFACE' ? Prisma.sql`AND p."deletedAt" IS NULL` : Prisma.empty;
      return Prisma.sql`SELECT p."id" FROM ${DEVICE_PORT_TABLES[end.terminationType]} p
        JOIN "Device" d ON d."id" = p."deviceId" AND d."deletedAt" IS NULL
        WHERE p."id" = ${end.terminationId} ${liveInterface}`;
    }),
    ' UNION ALL ',
  );
  const [row] = await client.$queryRaw<Array<{ count: number }>>`SELECT count(*)::int AS count FROM (${live}) live`;
  return row?.count === unique.length;
}

/** Stamps the live cables with an end on the given devices with the earliest of those devices' `deletedAt`. Runs after
 * the device stamp, in its transaction; locks the cables in id order so concurrent decommissions can't deadlock. */
export function softDeleteDeviceCables(
  client: Pick<Prisma.TransactionClient, '$executeRaw'>,
  deviceIds: string[],
): Prisma.PrismaPromise<number> {
  const ports = Prisma.join(
    Object.entries(DEVICE_PORT_TABLES).map(
      ([type, table]) => Prisma.sql`
        SELECT ${type}::"CableTerminationType" AS "type", "id", "deviceId"
          FROM ${table}
         WHERE "deviceId" = ANY(${deviceIds}::text[])`,
    ),
    ' UNION ALL ',
  );
  return client.$executeRaw`
    WITH dead AS (
      SELECT t."cableId", min(d."deletedAt") AS "deletedAt"
        FROM "CableTermination" t
        JOIN (${ports}) p ON p."type" = t."terminationType" AND p."id" = t."terminationId"
        JOIN "Device" d ON d."id" = p."deviceId" AND d."deletedAt" IS NOT NULL
       GROUP BY t."cableId"
    ), locked AS (
      SELECT "id" FROM "Cable"
       WHERE "id" IN (SELECT "cableId" FROM dead) AND "deletedAt" IS NULL
       ORDER BY "id"
         FOR UPDATE
    )
    UPDATE "Cable" c
       SET "deletedAt" = dead."deletedAt",
           "updatedAt" = now()
      FROM dead
      JOIN locked ON locked."id" = dead."cableId"
     WHERE c."id" = locked."id"
       AND c."deletedAt" IS NULL`;
}

// Serialization failure, deadlock, lock timeout.
const RETRYABLE_SQLSTATES = new Set(['40001', '40P01', '55P03']);

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

const isRetryableSqlState = (value: unknown) => typeof value === 'string' && RETRYABLE_SQLSTATES.has(value);

// adapter-pg keeps the SQLSTATE in `cause.originalCode`; an unmapped one (kind `postgres`) also sets `cause.code`.
function isRetryableCause(cause: unknown): boolean {
  return (
    field(cause, 'kind') === 'TransactionWriteConflict' ||
    isRetryableSqlState(field(cause, 'originalCode')) ||
    isRetryableSqlState(field(cause, 'code'))
  );
}

/** A cable write lost a race it may win on retry: a timeout (P2028) or a Postgres conflict or lock timeout. A raw
 * query's conflict wraps the adapter error; a model call's 40P01 or a COMMIT-time one is the bare adapter error. */
export function isRetryableCableWriteError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2028' || error.code === 'P2034') return true;
    return isRetryableSqlState(error.meta?.code) || isRetryableCause(field(error.meta?.driverAdapterError, 'cause'));
  }
  return field(error, 'name') === 'DriverAdapterError' && isRetryableCause(field(error, 'cause'));
}

export const CABLE_WRITE_RETRY_MESSAGE = 'The cable write conflicted with a concurrent change; please retry';
