// Proves tenant zone delete refuses while live devices still belong to the zone, before any Redis, DNS or prefix write.
// Setup: ZonesService built with mocked deps and a mocked transaction; the guard itself is not mocked.
import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ZoneRecord } from '../zone.record';
import { ZonesService } from '../zones.service';

const ZONE_ID = 'zone-1';

function makeService() {
  const context = {
    buildAuditPayload: vi.fn().mockReturnValue({ triggeredBy: 'u', triggeredByEmail: 'a@b' }),
    requirePermission: vi.fn(),
    organizationId: 'org-1',
  };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const prisma = { prefix: { count: vi.fn().mockResolvedValue(0) } };
  const zoneRedisAcl = {
    enabled: true,
    deleteUser: vi.fn().mockResolvedValue(undefined),
    convergeUserToDb: vi.fn().mockResolvedValue(undefined),
  };
  const prefixService = { clearVrrpVipsForZone: vi.fn().mockResolvedValue(undefined) };
  const dnsPublisher = { clearZoneDnsConfig: vi.fn().mockResolvedValue(undefined) };
  const eventBus = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
  const service = new ZonesService(
    prisma as never,
    context as never,
    { assignZoneSafe: vi.fn() } as never,
    {} as never,
    logger as never,
    zoneRedisAcl as never,
    prefixService as never,
    dnsPublisher as never,
    { republishForZone: vi.fn().mockResolvedValue(undefined) } as never,
    eventBus as never,
    { decide: vi.fn().mockReturnValue('APPROVED') } as never,
  );
  return { service, zoneRedisAcl, eventBus };
}

function mockActiveZone() {
  const zone = { data: { id: ZONE_ID, name: 'phx-az1' }, delete: vi.fn().mockResolvedValue(undefined) };
  vi.spyOn(ZoneRecord, 'findActiveById').mockResolvedValue(zone as never);
  return zone;
}

function mockTransaction(liveRows: Array<{ id: string }>, deviceCount: number) {
  const tx = {
    $executeRaw: vi.fn().mockResolvedValue(undefined),
    $queryRaw: vi.fn().mockResolvedValue(liveRows),
    device: { count: vi.fn().mockResolvedValue(deviceCount) },
    prefix: { count: vi.fn().mockResolvedValue(0), updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    zoneRedisCredential: {
      findUnique: vi.fn().mockResolvedValue({ zoneId: ZONE_ID, passwordHash: 'hash' }),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    dnsRecord: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    dnsDomain: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
  };
  vi.spyOn(ActiveRecordRegistry, 'transaction').mockImplementation(async (cb) => cb(tx as never));
  return tx;
}

describe('ZonesService.deleteZone with live devices', () => {
  afterEach(() => vi.restoreAllMocks());

  it('refuses with 409 while live devices belong to the zone and changes nothing', async () => {
    const zone = mockActiveZone();
    const tx = mockTransaction([{ id: ZONE_ID }], 23);
    const { service, zoneRedisAcl, eventBus } = makeService();

    const result = service.deleteZone(ZONE_ID);

    await expect(result).rejects.toBeInstanceOf(ConflictException);
    await expect(result).rejects.toThrow(
      'Cannot delete zone: 23 device(s) still belong to it. Delete them or move them to another zone first.',
    );
    expect(zoneRedisAcl.deleteUser).not.toHaveBeenCalled();
    expect(tx.prefix.updateMany).not.toHaveBeenCalled();
    expect(tx.dnsDomain.updateMany).not.toHaveBeenCalled();
    expect(zone.delete).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('takes the advisory lock, then the zone row lock, before counting devices', async () => {
    mockActiveZone();
    const tx = mockTransaction([{ id: ZONE_ID }], 0);
    const { service } = makeService();

    await expect(service.deleteZone(ZONE_ID)).resolves.toEqual({ success: true });

    expect(tx.$executeRaw.mock.calls[0]).toContain(`zone_redis_acl:${ZONE_ID}`);
    const [sql, ...values] = tx.$queryRaw.mock.calls[0];
    const text = sql.join('');
    expect(text).toContain('FROM "Zone"');
    expect(text).toContain('"deletedAt" IS NULL');
    expect(text).toContain('FOR UPDATE');
    expect(values).toEqual([ZONE_ID]);
    expect(tx.device.count).toHaveBeenCalledWith({ where: { zoneId: ZONE_ID, deletedAt: null } });

    const advisory = tx.$executeRaw.mock.invocationCallOrder[0];
    const rowLock = tx.$queryRaw.mock.invocationCallOrder[0];
    const count = tx.device.count.mock.invocationCallOrder[0];
    const prefixWrite = tx.prefix.updateMany.mock.invocationCallOrder[0];
    expect(advisory).toBeLessThan(rowLock);
    expect(rowLock).toBeLessThan(count);
    expect(count).toBeLessThan(prefixWrite);
  });

  it('answers 404 when a concurrent delete archived the zone first', async () => {
    mockActiveZone();
    mockTransaction([], 0);
    const { service, zoneRedisAcl } = makeService();

    await expect(service.deleteZone(ZONE_ID)).rejects.toBeInstanceOf(NotFoundException);
    expect(zoneRedisAcl.deleteUser).not.toHaveBeenCalled();
  });
});
