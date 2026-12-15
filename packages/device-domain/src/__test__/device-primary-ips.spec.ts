import type { Prisma } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';
import {
  attachDevicePrimaryIps,
  describeReleasedSlots,
  primaryIpReassignError,
  releasePrimaryIpSlots,
  retireIpsOnInterfaces,
  softDeleteDeviceInterfaces,
  withoutPrimaryIpSlots,
} from '../device-primary-ips';

const DEVICE = { id: 'dev-1', primaryIp4Id: 'ip-4', primaryIp6Id: 'ip-6', oobIpId: 'ip-oob' };
const rawSql = ([strings, ...values]: unknown[]) => ({ text: (strings as string[]).join('?'), values });

function client(device: typeof DEVICE | null, nextDeviceId?: string) {
  return {
    ipAddress: { findUnique: vi.fn().mockResolvedValue(device ? { interface: { device } } : { interface: null }) },
    interface: { findUnique: vi.fn().mockResolvedValue(nextDeviceId ? { deviceId: nextDeviceId } : null) },
  };
}

describe('releasePrimaryIpSlots', () => {
  it('nulls only the slots holding the released addresses and returns the devices it touched', async () => {
    const $queryRaw = vi.fn().mockResolvedValue([{ id: 'dev-1' }]);

    await expect(releasePrimaryIpSlots({ $queryRaw }, ['ip-4', 'ip-9'])).resolves.toEqual(['dev-1']);

    const sql = rawSql($queryRaw.mock.calls[0]);
    expect(sql.text.replace(/\s+/g, ' ')).toContain(
      'WHERE "primaryIp4Id" = ANY(?) OR "primaryIp6Id" = ANY(?) OR "oobIpId" = ANY(?) RETURNING id',
    );
    expect(sql.values).toEqual(Array(6).fill(['ip-4', 'ip-9']));
  });

  it('skips the query when there is nothing to release', async () => {
    const $queryRaw = vi.fn();

    await expect(releasePrimaryIpSlots({ $queryRaw }, [])).resolves.toEqual([]);
    expect($queryRaw).not.toHaveBeenCalled();
  });
});

describe('retireIpsOnInterfaces', () => {
  it('soft-deletes the live addresses of the interfaces and releases the slots they held', async () => {
    const now = new Date('2026-10-15T00:00:00.000Z');
    const tx = {
      ipAddress: { findMany: vi.fn().mockResolvedValue([{ id: 'ip-4' }]), updateMany: vi.fn() },
      $queryRaw: vi.fn().mockResolvedValue([{ id: 'dev-1' }]),
    };

    await expect(
      retireIpsOnInterfaces(tx as unknown as Pick<Prisma.TransactionClient, 'ipAddress'> & typeof tx, ['if-1'], now),
    ).resolves.toEqual(['dev-1']);

    const where = { interfaceId: { in: ['if-1'] }, deletedAt: null };
    expect(tx.ipAddress.findMany).toHaveBeenCalledWith({ where, select: { id: true } });
    expect(tx.ipAddress.updateMany).toHaveBeenCalledWith({ where, data: { deletedAt: now } });
    expect(rawSql(tx.$queryRaw.mock.calls[0]).values[0]).toEqual(['ip-4']);
  });

  it('does nothing for no interfaces', async () => {
    const tx = { ipAddress: { findMany: vi.fn(), updateMany: vi.fn() }, $queryRaw: vi.fn() };

    await expect(retireIpsOnInterfaces(tx as never, [])).resolves.toEqual([]);
    expect(tx.ipAddress.findMany).not.toHaveBeenCalled();
  });
});

describe('softDeleteDeviceInterfaces', () => {
  it('retires the IPs on the live interfaces of the device, then tombstones those interfaces', async () => {
    const now = new Date('2026-11-30T00:00:00.000Z');
    const tx = {
      interface: { findMany: vi.fn().mockResolvedValue([{ id: 'if-1' }, { id: 'if-2' }]), updateMany: vi.fn() },
      ipAddress: { findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn() },
      $queryRaw: vi.fn(),
    };

    await softDeleteDeviceInterfaces(tx as never, 'dev-1', now);

    const live = { deviceId: 'dev-1', deletedAt: null };
    expect(tx.interface.findMany).toHaveBeenCalledWith({ where: live, select: { id: true } });
    expect(tx.ipAddress.updateMany).toHaveBeenCalledWith({
      where: { interfaceId: { in: ['if-1', 'if-2'] }, deletedAt: null },
      data: { deletedAt: now },
    });
    expect(tx.interface.updateMany).toHaveBeenCalledWith({ where: live, data: { deletedAt: now } });
  });
});

describe('describeReleasedSlots', () => {
  it('names the cleared devices, or nothing', () => {
    expect(describeReleasedSlots(['dev-1', 'dev-2'])).toBe(', primary IP slots cleared on devices dev-1, dev-2');
    expect(describeReleasedSlots([])).toBe('');
  });
});

describe('primaryIpReassignError', () => {
  it('rejects unassigning a primary IP of its device', async () => {
    await expect(primaryIpReassignError(client(DEVICE) as never, 'ip-4', 'if-1', null)).resolves.toBe(
      'Cannot reassign IP address while it is designated as the primary IP for the parent object',
    );
  });

  it('rejects moving the OOB IP to another device', async () => {
    await expect(primaryIpReassignError(client(DEVICE, 'dev-2') as never, 'ip-oob', 'if-1', 'if-9')).resolves.toBe(
      'Cannot reassign IP address while it is designated as the OOB IP for the parent object',
    );
  });

  it('allows a move to another interface of the same device', async () => {
    await expect(primaryIpReassignError(client(DEVICE, 'dev-1') as never, 'ip-6', 'if-1', 'if-2')).resolves.toBeNull();
  });

  it('skips the lookup when the interface does not change', async () => {
    const lookups = client(DEVICE);

    await expect(primaryIpReassignError(lookups as never, 'ip-4', 'if-1', undefined)).resolves.toBeNull();
    await expect(primaryIpReassignError(lookups as never, 'ip-4', 'if-1', 'if-1')).resolves.toBeNull();
    expect(lookups.ipAddress.findUnique).not.toHaveBeenCalled();
  });

  it('allows any move of an address that fills no slot, or has no interface', async () => {
    await expect(primaryIpReassignError(client(DEVICE) as never, 'ip-other', 'if-1', null)).resolves.toBeNull();
    await expect(primaryIpReassignError(client(null) as never, 'ip-4', null, 'if-1')).resolves.toBeNull();
  });
});

describe('attachDevicePrimaryIps', () => {
  const ip = (id: string, address: string, vrf: unknown = null) => ({ id, address, deletedAt: null, vrf });

  it('reads every slot of every device in one query and fills each slot in the include shape', async () => {
    const vrf = { id: 'vrf-1', name: 'tenant', zone: { id: 'zone-1', name: 'Andromeda' } };
    const findMany = vi.fn().mockResolvedValue([ip('ip-4', '10.0.0.4', vrf), ip('ip-oob', '10.9.0.1')]);
    const devices: Record<string, unknown>[] = [
      { id: 'dev-1', primaryIp4Id: 'ip-4', primaryIp6Id: null, oobIpId: 'ip-oob' },
      { id: 'dev-2', primaryIp4Id: 'ip-4', primaryIp6Id: null, oobIpId: null },
    ];

    await attachDevicePrimaryIps({ ipAddress: { findMany } } as never, devices);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { id: { in: ['ip-4', 'ip-oob'] } },
      select: {
        id: true,
        address: true,
        deletedAt: true,
        vrf: { select: { id: true, name: true, zone: { select: { id: true, name: true } } } },
      },
    });
    expect(devices[0]).toMatchObject({
      primaryIp4: ip('ip-4', '10.0.0.4', vrf),
      primaryIp6: null,
      oobIp: ip('ip-oob', '10.9.0.1'),
    });
    expect(devices[1]).toMatchObject({ primaryIp4: ip('ip-4', '10.0.0.4', vrf), primaryIp6: null, oobIp: null });
  });

  it('skips the read when no slot is set, and still nulls every slot', async () => {
    const findMany = vi.fn();
    const devices: Record<string, unknown>[] = [{ id: 'dev-1', primaryIp4Id: null, primaryIp6Id: null, oobIpId: null }];

    await attachDevicePrimaryIps({ ipAddress: { findMany } } as never, devices);

    expect(findMany).not.toHaveBeenCalled();
    expect(devices[0]).toMatchObject({ primaryIp4: null, primaryIp6: null, oobIp: null });
  });

  it('drops only the three slot relations from an include', () => {
    expect(withoutPrimaryIpSlots({ primaryIp4: {}, primaryIp6: {}, oobIp: {}, zone: true })).toEqual({ zone: true });
  });
});
