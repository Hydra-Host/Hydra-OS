import type { DevicePrimaryIp, DevicePrimaryIps, SetDevicePrimaryIpsRequest } from '@repo/api-client';
import { Prisma, type PrismaClient } from '@repo/database';
import { isIP } from 'node:net';
import { z } from 'zod';

export const nameSelect = { select: { id: true, name: true } } as const;
const primaryIpSelect = {
  select: { id: true, address: true, deletedAt: true, vrf: { select: { id: true, name: true, zone: nameSelect } } },
} as const;

export const devicePrimaryIpsInclude = {
  primaryIp4: primaryIpSelect,
  primaryIp6: primaryIpSelect,
  oobIp: primaryIpSelect,
} as const;

type PrimaryIpSlot = keyof typeof devicePrimaryIpsInclude;
const PRIMARY_IP_SLOT_FKS = {
  primaryIp4: 'primaryIp4Id',
  primaryIp6: 'primaryIp6Id',
  oobIp: 'oobIpId',
} as const satisfies Record<PrimaryIpSlot, string>;

export type PrimaryIpSlotFks = { primaryIp4Id?: string | null; primaryIp6Id?: string | null; oobIpId?: string | null };

/** `include` minus the three slot relations, for list reads that fill them with `attachDevicePrimaryIps`. */
export function withoutPrimaryIpSlots<T extends object>(include: T): Omit<T, PrimaryIpSlot> {
  const rest = { ...include } as unknown as Record<string, unknown>;
  for (const slot of Object.keys(PRIMARY_IP_SLOT_FKS)) delete rest[slot];
  return rest as Omit<T, PrimaryIpSlot>;
}

// The nested include runs IpAddress, Vrf and Zone once per slot (nine queries per list read); this is one read for all.
/** Fills each device's primaryIp4/primaryIp6/oobIp, in the include's shape, from one IpAddress → Vrf → Zone read for all slots. */
export async function attachDevicePrimaryIps(
  client: Pick<PrismaClient, 'ipAddress'>,
  devices: readonly PrimaryIpSlotFks[],
): Promise<void> {
  const ids = new Set<string>();
  for (const device of devices) {
    for (const fk of Object.values(PRIMARY_IP_SLOT_FKS)) {
      const id = device[fk];
      if (typeof id === 'string') ids.add(id);
    }
  }
  const rows =
    ids.size === 0
      ? []
      : await client.ipAddress.findMany({ where: { id: { in: [...ids] } }, select: primaryIpSelect.select });
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const device of devices) {
    const target = device as Record<string, unknown>;
    for (const [slot, fk] of Object.entries(PRIMARY_IP_SLOT_FKS)) {
      const id = device[fk];
      target[slot] = typeof id === 'string' ? (byId.get(id) ?? null) : null;
    }
  }
}

export const NameRowSchema = z.object({ id: z.string(), name: z.string() });
const PrimaryIpRowSchema = z
  .object({
    id: z.string(),
    address: z.string(),
    deletedAt: z.date().nullable(),
    vrf: NameRowSchema.extend({ zone: NameRowSchema.nullable() }).nullable(),
  })
  .nullish();

export const DevicePrimaryIpsRowSchema = z.object({
  primaryIp4: PrimaryIpRowSchema,
  primaryIp6: PrimaryIpRowSchema,
  oobIp: PrimaryIpRowSchema,
});
export type DevicePrimaryIpsRow = z.infer<typeof DevicePrimaryIpsRowSchema>;

// The FKs only null out on a hard delete, so a soft-deleted address still sits in its slot.
function primaryIp(row: DevicePrimaryIpsRow['primaryIp4']): DevicePrimaryIp | null {
  if (!row || row.deletedAt) return null;
  const { vrf } = row;
  return {
    id: row.id,
    address: row.address,
    vrf: vrf ? { id: vrf.id, name: vrf.name } : null,
    zone: vrf?.zone ? { id: vrf.zone.id, name: vrf.zone.name } : null,
  };
}

export function devicePrimaryIps(row: DevicePrimaryIpsRow): DevicePrimaryIps {
  return {
    primaryIp4: primaryIp(row.primaryIp4),
    primaryIp6: primaryIp(row.primaryIp6),
    oobIp: primaryIp(row.oobIp),
  };
}

const SLOTS = [
  { slot: 'primaryIp4Id', family: 4 },
  { slot: 'primaryIp6Id', family: 6 },
  { slot: 'oobIpId', family: null },
] as const;

type LiveInterface = { deviceId: string; deletedAt: Date | null } | null;

// Includes the NAT-inside escape hatch; OOB has no family check.
export async function primaryIpsError(
  client: Pick<PrismaClient, 'ipAddress'>,
  deviceId: string,
  input: SetDevicePrimaryIpsRequest,
): Promise<string | null> {
  const ids = SLOTS.map(({ slot }) => input[slot]).filter((id): id is string => typeof id === 'string');
  if (ids.length === 0) return null;
  const rows = await client.ipAddress.findMany({
    where: { id: { in: ids }, deletedAt: null },
    select: {
      id: true,
      address: true,
      interface: { select: { deviceId: true, deletedAt: true } },
      natInside: { select: { deletedAt: true, interface: { select: { deviceId: true, deletedAt: true } } } },
    },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const onDevice = (iface: LiveInterface) => iface?.deviceId === deviceId && iface.deletedAt === null;

  for (const { slot, family } of SLOTS) {
    const id = input[slot];
    if (typeof id !== 'string') continue;
    const ip = byId.get(id);
    if (!ip) return `IP address ${id} not found`;
    if (family !== null && isIP(ip.address.split('/')[0]) !== family) {
      return `${ip.address} is not an IPv${family} address`;
    }
    const natInsideOnDevice = ip.natInside?.deletedAt === null && onDevice(ip.natInside.interface);
    if (!onDevice(ip.interface) && !natInsideOnDevice) {
      return `The specified IP address (${ip.address}) is not assigned to this device`;
    }
  }
  return null;
}

export const PRIMARY_IP_TAKEN = 'One of these addresses is already a primary or out-of-band IP of another device';

export function describePrimaryIps({ primaryIp4, primaryIp6, oobIp }: DevicePrimaryIps): string {
  return `v4=${primaryIp4?.address ?? '-'} v6=${primaryIp6?.address ?? '-'} oob=${oobIp?.address ?? '-'}`;
}

type RawQuery = { $queryRaw<T>(query: TemplateStringsArray, ...values: unknown[]): PromiseLike<T> };

// A hard delete would null these FKs (SET_NULL); a soft delete has to, in the same transaction.
/** Nulls every device slot holding one of `ipIds`; returns the devices it cleared. */
export async function releasePrimaryIpSlots(tx: RawQuery, ipIds: string[]): Promise<string[]> {
  if (ipIds.length === 0) return [];
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    UPDATE "Device" SET
      "primaryIp4Id" = CASE WHEN "primaryIp4Id" = ANY(${ipIds}) THEN NULL ELSE "primaryIp4Id" END,
      "primaryIp6Id" = CASE WHEN "primaryIp6Id" = ANY(${ipIds}) THEN NULL ELSE "primaryIp6Id" END,
      "oobIpId" = CASE WHEN "oobIpId" = ANY(${ipIds}) THEN NULL ELSE "oobIpId" END,
      "updatedAt" = now()
    WHERE "primaryIp4Id" = ANY(${ipIds}) OR "primaryIp6Id" = ANY(${ipIds}) OR "oobIpId" = ANY(${ipIds})
    RETURNING id`;
  return rows.map((row) => row.id);
}

/** Soft-deletes the live IPs on these interfaces and releases the slots they held; returns the devices cleared. */
export async function retireIpsOnInterfaces(
  tx: RawQuery & Pick<Prisma.TransactionClient, 'ipAddress'>,
  interfaceIds: string[],
  now = new Date(),
): Promise<string[]> {
  if (interfaceIds.length === 0) return [];
  const where = { interfaceId: { in: interfaceIds }, deletedAt: null };
  const ips = await tx.ipAddress.findMany({ where, select: { id: true } });
  await tx.ipAddress.updateMany({ where, data: { deletedAt: now } });
  return releasePrimaryIpSlots(
    tx,
    ips.map((ip) => ip.id),
  );
}

/** Soft-deletes the live interfaces of a device and the IPs on them, in the caller's tombstone transaction. */
export async function softDeleteDeviceInterfaces(
  tx: RawQuery & Pick<Prisma.TransactionClient, 'ipAddress' | 'interface'>,
  deviceId: string,
  now: Date,
): Promise<void> {
  const where = { deviceId, deletedAt: null };
  const ifaces = await tx.interface.findMany({ where, select: { id: true } });
  await retireIpsOnInterfaces(
    tx,
    ifaces.map((iface) => iface.id),
    now,
  );
  await tx.interface.updateMany({ where, data: { deletedAt: now } });
}

export function describeReleasedSlots(deviceIds: string[]): string {
  return deviceIds.length > 0 ? `, primary IP slots cleared on devices ${deviceIds.join(', ')}` : '';
}

/** An IP that is a primary or OOB IP of its interface's device cannot move off it or be unassigned until the slot
 * is cleared. `undefined` means the interface is unchanged. */
export async function primaryIpReassignError(
  client: Pick<PrismaClient, 'ipAddress' | 'interface'>,
  ipId: string,
  currentInterfaceId: string | null,
  nextInterfaceId: string | null | undefined,
): Promise<string | null> {
  if (nextInterfaceId === undefined || nextInterfaceId === currentInterfaceId) return null;
  const ip = await client.ipAddress.findUnique({
    where: { id: ipId },
    select: {
      interface: {
        select: { device: { select: { id: true, primaryIp4Id: true, primaryIp6Id: true, oobIpId: true } } },
      },
    },
  });
  const parent = ip?.interface?.device;
  if (!parent) return null;
  const slot =
    parent.oobIpId === ipId ? 'OOB' : [parent.primaryIp4Id, parent.primaryIp6Id].includes(ipId) ? 'primary' : null;
  if (!slot) return null;
  if (nextInterfaceId) {
    const next = await client.interface.findUnique({ where: { id: nextInterfaceId }, select: { deviceId: true } });
    if (next?.deviceId === parent.id) return null;
  }
  return `Cannot reassign IP address while it is designated as the ${slot} IP for the parent object`;
}
