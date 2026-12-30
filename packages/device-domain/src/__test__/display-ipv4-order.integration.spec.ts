// Real-DB proof (DATABASE_URL) that the IP sort orders servers by the IPv4 that DeviceSpecHelper.ipv4 shows.
import { createPrismaClient, EgressType, type PrismaClient } from '@repo/database';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeviceSpecHelper } from '../device-spec.helper';
import { orderDeviceIdsByDisplayIpv4 } from '../display-ipv4-order.query';

const connectionString = process.env.DATABASE_URL;

describe.skipIf(!connectionString)('orderDeviceIdsByDisplayIpv4 (real DB)', () => {
  const run = randomUUID();
  const names = new Map<string, string>();
  let prisma: PrismaClient;
  let organizationId: string;
  let zoneId: string;

  const device = async (name: string, egressType: EgressType | null = EgressType.Public) => {
    const { id } = await prisma.device.create({
      data: { name: `${name}-${run}`, supplierId: organizationId, zoneId, egressType },
    });
    names.set(id, name);
    return id;
  };
  const nic = async (deviceId: string, name: string, mgmtOnly = false) =>
    (await prisma.interface.create({ data: { deviceId, name, mgmtOnly } })).id;
  const ip = async (address: string, links: { interfaceId?: string; natInsideId?: string; deletedAt?: Date } = {}) =>
    (await prisma.ipAddress.create({ data: { address, organizationId, ...links } })).id;

  const order = async (direction: 'asc' | 'desc', skip = 0, take = 50) =>
    (await orderDeviceIdsByDisplayIpv4(prisma, [...names.keys()], direction, skip, take)).map((id) => names.get(id));

  beforeAll(async () => {
    prisma = createPrismaClient({ connectionString: connectionString! });
    organizationId = (
      await prisma.organization.create({ data: { name: `ip-order-${run}`, tenantType: 'SupplyCustomer' } })
    ).id;
    zoneId = (
      await prisma.zone.create({
        data: { name: `ip-order-${run}`, organizationId, defaultEgressType: EgressType.NAT },
      })
    ).id;

    await ip('10.77.0.10/24', { interfaceId: await nic(await device('ten'), 'eth0') });
    await ip('10.77.0.9/32', { interfaceId: await nic(await device('nine-host-mask'), 'eth0') });

    const slot = await device('slot-two');
    await ip('10.77.0.200/24', { interfaceId: await nic(slot, 'eth0') });
    await prisma.device.update({ where: { id: slot }, data: { primaryIp4Id: await ip('10.77.0.2/24') } });

    const deletedSlot = await device('deleted-slot-thirty');
    await ip('10.77.0.30/24', { interfaceId: await nic(deletedSlot, 'eth0') });
    await prisma.device.update({
      where: { id: deletedSlot },
      data: { primaryIp4Id: await ip('10.77.0.1/24', { deletedAt: new Date() }) },
    });

    const firstNic = await device('first-nic-forty');
    await ip('10.77.0.3/24', { interfaceId: await nic(firstNic, 'eth1') });
    await ip('10.77.0.40/24', { interfaceId: await nic(firstNic, 'eth0') });

    const mapped = await device('nat-mapped-public', EgressType.NAT);
    await ip('203.0.113.77/32', { natInsideId: await ip('10.77.0.4/24', { interfaceId: await nic(mapped, 'eth0') }) });

    await ip('10.77.0.5/24', { interfaceId: await nic(await device('blank-a-nat-unmapped', null), 'eth0') });
    await ip('10.77.0.6/24', { interfaceId: await nic(await device('blank-b-mgmt-only'), 'bmc', true) });
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    const deviceId = { in: [...names.keys()] };
    await prisma.device.updateMany({ where: { id: deviceId }, data: { primaryIp4Id: null } });
    await prisma.ipAddress.deleteMany({ where: { organizationId } });
    await prisma.interface.deleteMany({ where: { deviceId } });
    await prisma.device.deleteMany({ where: { id: deviceId } });
    await prisma.zone.deleteMany({ where: { id: zoneId } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.$disconnect();
  }, 60_000);

  const SHOWN = [
    'slot-two',
    'nine-host-mask',
    'ten',
    'deleted-slot-thirty',
    'first-nic-forty',
    'nat-mapped-public',
  ];
  const BLANK = ['blank-a-nat-unmapped', 'blank-b-mgmt-only'];

  it('sorts numerically whatever the mask, with servers that show no address last in both directions', async () => {
    expect(await order('asc')).toEqual([...SHOWN, ...BLANK]);
    expect(await order('desc')).toEqual([...[...SHOWN].reverse(), ...BLANK]);
  });

  it('pages without skipping or repeating a server', async () => {
    const pages = [await order('asc', 0, 3), await order('asc', 3, 3), await order('asc', 6, 3)];
    expect(pages.flat()).toEqual([...SHOWN, ...BLANK]);
  });

  it('follows the address that the column shows', async () => {
    const rows = await prisma.device.findMany({
      where: { id: { in: [...names.keys()] } },
      include: {
        primaryIp4: { include: { vrf: { select: { id: true, name: true } } } },
        zone: { select: { id: true, name: true, uuidSuffix: true, defaultEgressType: true, region: true } },
        interfaces: {
          where: { deletedAt: null },
          orderBy: { name: 'asc' },
          include: {
            ipAddresses: {
              where: { deletedAt: null },
              include: { natOutside: { where: { deletedAt: null }, select: { address: true } } },
            },
          },
        },
      },
    });
    const shown = new Map(rows.map((row) => [names.get(row.id), DeviceSpecHelper.ipv4(row)]));

    expect((await order('asc')).map((name) => shown.get(name))).toEqual([
      '10.77.0.2',
      '10.77.0.9',
      '10.77.0.10',
      '10.77.0.30',
      '10.77.0.40',
      '203.0.113.77',
      '',
      '',
    ]);
  });
});
