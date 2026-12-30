import { Test } from '@nestjs/testing';
import { createPrismaClient, Prisma, type PrismaClient as ImportedPrismaClient } from '@repo/database';
import { ContextService } from 'src/common/context/context.service';
import { isNatPrefixSql } from 'src/ipam/prefix/nat-prefix.sql';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createFreshDatabase, type FreshDatabase } from '../../__test__/fresh-database';
import { ZctrlEgressService } from '../zctrl-egress.service';

describe('ZctrlEgressService (real migrated Postgres)', () => {
  let database: FreshDatabase | undefined;
  let prisma: ImportedPrismaClient;
  let service: ZctrlEgressService;
  let pendingZoneId: string;

  const insertPrefix = (
    organizationId: string,
    zoneId: string,
    cidr: string,
    options: {
      role?: 'NAT' | 'PRIMARY';
      status?: 'ACTIVE' | 'DEPRECATED';
      deleted?: boolean;
      prefixRoleId?: string;
    } = {},
  ) => prisma.$queryRaw<{ id: string }[]>`
    INSERT INTO "Prefix" (id, prefix, role, status, "prefixRoleId", "organizationId", "zoneId", "deletedAt", "updatedAt")
    VALUES (
      gen_random_uuid()::text, ${cidr}::cidr, ${options.role ?? null}::"IpamRole",
      ${options.status ?? 'ACTIVE'}::"PrefixStatus", ${options.prefixRoleId ?? null},
      ${organizationId}, ${zoneId}, ${options.deleted ? new Date() : null}, now()
    )
    RETURNING id
  `;

  async function addDevice(
    organizationId: string,
    zoneId: string,
    name: string,
    options: { role?: 'Bridge' | 'Server'; deleted?: boolean } = {},
  ) {
    return prisma.device.create({
      data: {
        name,
        role: options.role ?? 'Bridge',
        zoneId,
        supplierId: organizationId,
        deletedAt: options.deleted ? new Date() : null,
      },
    });
  }

  async function addInterface(deviceId: string, name = 'eth0', deleted = false) {
    return prisma.interface.create({ data: { name, deviceId, deletedAt: deleted ? new Date() : null } });
  }

  async function addIp(
    organizationId: string,
    address: string,
    options: { interfaceId?: string; natInsideId?: string; deleted?: boolean; status?: 'ACTIVE' | 'DEPRECATED' } = {},
  ) {
    return prisma.ipAddress.create({
      data: {
        address,
        organizationId,
        interfaceId: options.interfaceId ?? null,
        natInsideId: options.natInsideId ?? null,
        status: options.status ?? 'ACTIVE',
        deletedAt: options.deleted ? new Date() : null,
      },
    });
  }

  beforeAll(async () => {
    database = await createFreshDatabase('hydraos_zctrl_egress');
    prisma = createPrismaClient({ connectionString: database.url });

    const operator = await prisma.organization.create({
      data: { name: 'egress-operator', tenantType: 'SupplyCustomer', isInstanceOperator: true },
    });
    const tenant = await prisma.organization.create({ data: { name: 'egress-tenant', tenantType: 'SupplyCustomer' } });

    const operatorZone = await prisma.zone.create({
      data: { name: 'Verizon Richardson', uuidSuffix: '0f877', organizationId: operator.id },
    });
    const tenantZone = await prisma.zone.create({
      data: { name: 'Tenant zone', uuidSuffix: 'b0001', organizationId: tenant.id },
    });
    const zoneWithoutBridge = await prisma.zone.create({
      data: { name: 'No bridge', uuidSuffix: 'c0002', organizationId: tenant.id },
    });
    const deletedZone = await prisma.zone.create({
      data: { name: 'Deleted zone', uuidSuffix: 'd0003', organizationId: tenant.id, deletedAt: new Date() },
    });

    const pendingZone = await prisma.zone.create({
      data: { name: 'Pending zone', uuidSuffix: 'e0004', organizationId: tenant.id, approvalState: 'PENDING' },
    });
    pendingZoneId = pendingZone.id;

    const operatorBridge = await addDevice(operator.id, operatorZone.id, 'bridge-operator');
    const operatorWan = await addInterface(operatorBridge.id, 'wan0');
    const operatorInside = await addIp(operator.id, '10.0.0.2/24', { interfaceId: operatorWan.id });
    await addIp(operator.id, '203.0.114.10/32', { natInsideId: operatorInside.id });
    await addIp(operator.id, '198.51.99.1/32', { natInsideId: operatorInside.id, deleted: true });
    await addIp(operator.id, '198.51.99.2/32', { natInsideId: operatorInside.id, status: 'DEPRECATED' });
    await addIp(operator.id, '63.97.218.5/24', { interfaceId: operatorWan.id });
    await addIp(operator.id, '2001:db8::5/64', { interfaceId: operatorWan.id });
    await addIp(operator.id, '72.0.0.1/32', { interfaceId: operatorWan.id, deleted: true });
    await addIp(operator.id, '72.0.0.2/32', { interfaceId: operatorWan.id, status: 'DEPRECATED' });
    const deletedInterface = await addInterface(operatorBridge.id, 'old0', true);
    await addIp(operator.id, '73.0.0.1/32', { interfaceId: deletedInterface.id });

    const tenantBridge = await addDevice(tenant.id, tenantZone.id, 'bridge-tenant-a');
    const tenantInside = await addIp(tenant.id, '10.1.0.2/24', {
      interfaceId: (await addInterface(tenantBridge.id)).id,
    });
    await addIp(tenant.id, '64.1.1.1/32', { natInsideId: tenantInside.id });
    const secondBridge = await addDevice(tenant.id, tenantZone.id, 'bridge-tenant-b');
    const secondInside = await addIp(tenant.id, '10.1.0.3/24', {
      interfaceId: (await addInterface(secondBridge.id)).id,
    });
    await addIp(operator.id, '64.1.1.1/32', { natInsideId: secondInside.id });

    const deletedBridge = await addDevice(tenant.id, tenantZone.id, 'bridge-deleted', { deleted: true });
    await addIp(tenant.id, '70.0.0.1/32', { interfaceId: (await addInterface(deletedBridge.id)).id });
    const server = await addDevice(tenant.id, tenantZone.id, 'server-1', { role: 'Server' });
    await addIp(tenant.id, '71.0.0.1/32', { interfaceId: (await addInterface(server.id)).id });
    const bridgeInDeletedZone = await addDevice(tenant.id, deletedZone.id, 'bridge-deleted-zone');
    await addIp(tenant.id, '74.0.0.1/32', { interfaceId: (await addInterface(bridgeInDeletedZone.id)).id });

    const pendingBridge = await addDevice(tenant.id, pendingZone.id, 'bridge-pending');
    const pendingInside = await addIp(tenant.id, '10.9.0.2/24', {
      interfaceId: (await addInterface(pendingBridge.id)).id,
    });
    await addIp(tenant.id, '80.0.0.1/32', { natInsideId: pendingInside.id });
    await addIp(tenant.id, '81.0.0.1/32', { interfaceId: (await addInterface(pendingBridge.id, 'eth1')).id });
    await insertPrefix(tenant.id, pendingZone.id, '82.0.0.0/24', { role: 'NAT' });

    const natSlugRole = await prisma.ipamPrefixVlanRole.create({ data: { name: 'NAT prefix', slug: 'nat-prefix' } });
    const [taggedPrefix] = await insertPrefix(operator.id, operatorZone.id, '66.0.0.0/29');
    const tag = await prisma.tag.create({ data: { name: 'NAT prefix', slug: 'nat-prefix' } });
    await prisma.tagAssignment.create({ data: { tagId: tag.id, objectType: 'PREFIX', objectId: taggedPrefix.id } });

    await insertPrefix(operator.id, operatorZone.id, '63.97.218.0/24', { role: 'NAT' });
    await insertPrefix(operator.id, operatorZone.id, '65.0.0.0/28', { prefixRoleId: natSlugRole.id });
    await insertPrefix(tenant.id, tenantZone.id, '64.2.0.0/24', { role: 'NAT' });
    await insertPrefix(operator.id, operatorZone.id, '67.0.0.0/24', { role: 'NAT', status: 'DEPRECATED' });
    await insertPrefix(operator.id, operatorZone.id, '68.0.0.0/24', { role: 'NAT', deleted: true });
    await insertPrefix(operator.id, operatorZone.id, '69.0.0.0/24', { role: 'PRIMARY' });
    await insertPrefix(operator.id, operatorZone.id, '10.200.0.0/16', { role: 'NAT' });
    await insertPrefix(operator.id, operatorZone.id, '2001:db8:1::/48', { role: 'NAT' });
    await insertPrefix(tenant.id, zoneWithoutBridge.id, '75.0.0.0/24', { role: 'NAT' });
    const natRole = await prisma.ipamPrefixVlanRole.create({ data: { name: 'NAT', slug: 'nat' } });
    await insertPrefix(tenant.id, zoneWithoutBridge.id, '76.0.0.0/24', { prefixRoleId: natRole.id });
    const otherRole = await prisma.ipamPrefixVlanRole.create({ data: { name: 'Transit', slug: 'transit' } });
    await insertPrefix(tenant.id, zoneWithoutBridge.id, '77.0.0.0/24', { prefixRoleId: otherRole.id });
    await insertPrefix(tenant.id, zoneWithoutBridge.id, '78.0.0.0/24');

    const moduleRef = await Test.createTestingModule({
      providers: [
        ZctrlEgressService,
        { provide: PrismaClient, useValue: prisma },
        { provide: ContextService, useValue: { requirePermission: vi.fn() } },
      ],
    }).compile();
    service = moduleRef.get(ZctrlEgressService);
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await database?.drop();
  });

  it('returns the public egress networks of the bridges of every organization', async () => {
    const { networks } = await service.getEgressNetworks();

    expect(networks).toEqual([
      {
        cidr: '63.97.218.0/24',
        kind: 'nat-prefix',
        zone: { uuidSuffix: '0f877', name: 'Verizon Richardson' },
        devices: [],
      },
      {
        cidr: '63.97.218.5/32',
        kind: 'public-interface',
        zone: { uuidSuffix: '0f877', name: 'Verizon Richardson' },
        devices: ['bridge-operator'],
      },
      {
        cidr: '64.1.1.1/32',
        kind: 'wan',
        zone: { uuidSuffix: 'b0001', name: 'Tenant zone' },
        devices: ['bridge-tenant-a', 'bridge-tenant-b'],
      },
      { cidr: '64.2.0.0/24', kind: 'nat-prefix', zone: { uuidSuffix: 'b0001', name: 'Tenant zone' }, devices: [] },
      {
        cidr: '65.0.0.0/28',
        kind: 'nat-prefix',
        zone: { uuidSuffix: '0f877', name: 'Verizon Richardson' },
        devices: [],
      },
      {
        cidr: '66.0.0.0/29',
        kind: 'nat-prefix',
        zone: { uuidSuffix: '0f877', name: 'Verizon Richardson' },
        devices: [],
      },
      {
        cidr: '203.0.114.10/32',
        kind: 'wan',
        zone: { uuidSuffix: '0f877', name: 'Verizon Richardson' },
        devices: ['bridge-operator'],
      },
    ]);
  });

  it('lists no network of a zone that is pending approval', async () => {
    const { networks } = await service.getEgressNetworks();

    const cidrs = networks.map((network) => network.cidr);
    expect(cidrs).not.toContain('80.0.0.1/32');
    expect(cidrs).not.toContain('81.0.0.1/32');
    expect(cidrs).not.toContain('82.0.0.0/24');
    expect(networks.some((network) => network.zone.uuidSuffix === 'e0004')).toBe(false);
  });

  it('lists the same networks once the zone is approved', async () => {
    await prisma.zone.update({ where: { id: pendingZoneId }, data: { approvalState: 'APPROVED' } });
    try {
      const { networks } = await service.getEgressNetworks();

      expect(networks.filter((network) => network.zone.uuidSuffix === 'e0004')).toEqual([
        { cidr: '80.0.0.1/32', kind: 'wan', zone: { uuidSuffix: 'e0004', name: 'Pending zone' }, devices: ['bridge-pending'] },
        {
          cidr: '81.0.0.1/32',
          kind: 'public-interface',
          zone: { uuidSuffix: 'e0004', name: 'Pending zone' },
          devices: ['bridge-pending'],
        },
        { cidr: '82.0.0.0/24', kind: 'nat-prefix', zone: { uuidSuffix: 'e0004', name: 'Pending zone' }, devices: [] },
      ]);
    } finally {
      await prisma.zone.update({ where: { id: pendingZoneId }, data: { approvalState: 'PENDING' } });
    }
  });

  it('classifies a NAT prefix by role, prefix role slug or tag, and the negation keeps every other prefix', async () => {
    const select = (where: Prisma.Sql) => prisma.$queryRaw<{ cidr: string }[]>`
      SELECT p.prefix::text AS cidr
      FROM "Prefix" p
      LEFT JOIN "IpamPrefixVlanRole" pr ON pr.id = p."prefixRoleId"
      WHERE ${where}
    `;
    const nat = (await select(isNatPrefixSql('p', 'pr'))).map((row) => row.cidr).sort();
    const other = (await select(Prisma.sql`NOT ${isNatPrefixSql('p', 'pr')}`)).map((row) => row.cidr).sort();

    expect(nat).toEqual(
      [
        '10.200.0.0/16',
        '2001:db8:1::/48',
        '63.97.218.0/24',
        '64.2.0.0/24',
        '65.0.0.0/28',
        '66.0.0.0/29',
        '67.0.0.0/24',
        '68.0.0.0/24',
        '75.0.0.0/24',
        '76.0.0.0/24',
        '82.0.0.0/24',
      ].sort(),
    );
    expect(other).toEqual(['69.0.0.0/24', '77.0.0.0/24', '78.0.0.0/24']);
  });

  it('refuses an alias that is not a plain SQL name', () => {
    expect(() => isNatPrefixSql('p; DROP TABLE "Prefix"', 'pr')).toThrow('Invalid SQL alias');
  });
});
