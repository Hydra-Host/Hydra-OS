import { DeviceRole, type PrismaClient } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';
import { zoneInventory } from '../zone-inventory.query';

function fakePrisma() {
  const count = (value: number) => vi.fn().mockResolvedValue(value);
  const prisma = {
    device: {
      groupBy: vi
        .fn()
        .mockResolvedValueOnce([
          { role: DeviceRole.PDU, _count: { _all: 292 } },
          { role: DeviceRole.Switch, _count: { _all: 40 } },
        ])
        .mockResolvedValueOnce([{ role: DeviceRole.PDU, _count: { _all: 292 } }]),
    },
    rack: { count: count(78) },
    interface: { count: count(1200) },
    prefix: { count: count(47) },
    vlan: { count: count(12) },
    ipRange: { count: count(3) },
    circuit: { count: count(6) },
    bgpSession: { count: count(8) },
    cluster: { count: count(1) },
    $queryRaw: vi.fn().mockResolvedValue([{ count: 500 }]),
  };
  return { prisma, client: prisma as unknown as PrismaClient };
}

describe('zoneInventory', () => {
  it('counts every object in the zone, scoped like each list', async () => {
    const { prisma, client } = fakePrisma();

    const inventory = await zoneInventory(client, 'zone-1', 'org-1');

    expect(inventory).toEqual({
      devicesByRole: [
        { role: DeviceRole.Switch, count: 40 },
        { role: DeviceRole.PDU, count: 292 },
      ],
      unrackedByRole: [{ role: DeviceRole.PDU, count: 292 }],
      racks: 78,
      cables: 500,
      interfaces: 1200,
      prefixes: 47,
      vlans: 12,
      ipRanges: 3,
      circuits: 6,
      bgpSessions: 8,
      clusters: 1,
    });
    expect(prisma.device.groupBy.mock.calls[0][0].where).toEqual({
      zoneId: 'zone-1',
      supplierId: 'org-1',
      deletedAt: null,
    });
    expect(prisma.rack.count).toHaveBeenCalledWith({ where: { organizationId: 'org-1', zoneId: 'zone-1', deletedAt: null } });
    expect(prisma.interface.count).toHaveBeenCalledWith({
      where: { deletedAt: null, device: { zoneId: 'zone-1', supplierId: 'org-1' } },
    });
    expect(prisma.prefix.count).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', zoneId: 'zone-1', deletedAt: null },
    });
    expect(prisma.bgpSession.count).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', device: { zoneId: 'zone-1' } },
    });
    expect(prisma.cluster.count).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', zoneId: 'zone-1', dateDeleted: null },
    });
  });

  it('drops every tenant pin in the admin scope', async () => {
    const { prisma, client } = fakePrisma();

    await zoneInventory(client, 'zone-1', null);

    expect(prisma.device.groupBy.mock.calls[0][0].where).toEqual({ zoneId: 'zone-1', deletedAt: null });
    expect(prisma.rack.count).toHaveBeenCalledWith({ where: { zoneId: 'zone-1', deletedAt: null } });
    expect(prisma.interface.count).toHaveBeenCalledWith({ where: { deletedAt: null, device: { zoneId: 'zone-1' } } });
    expect(prisma.prefix.count).toHaveBeenCalledWith({ where: { zoneId: 'zone-1', deletedAt: null } });
    expect(prisma.bgpSession.count).toHaveBeenCalledWith({ where: { device: { zoneId: 'zone-1' } } });
    expect(prisma.cluster.count).toHaveBeenCalledWith({ where: { zoneId: 'zone-1', dateDeleted: null } });
  });
});
