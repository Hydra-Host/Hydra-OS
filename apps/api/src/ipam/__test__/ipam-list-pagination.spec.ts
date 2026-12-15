import type { ContextService } from 'src/common/context/context.service';
import type { PrismaClient } from 'src/prisma/prisma.client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IpAddressRepository } from '../ip-address/ip-address.repository';
import { IpRangeRepository } from '../ip-range/ip-range.repository';
import { IpamRoleRepository } from '../ipam-role/ipam-role.repository';
import { PrefixRepository } from '../prefix/prefix.repository';
import { VlanRepository } from '../vlan/vlan.repository';
import { VrfRepository } from '../vrf/vrf.repository';
import { captureSql, type CapturedSql } from './sql-capture';

const VLAN_ROW = {
  id: 'vlan-1',
  name: 'storage',
  vid: 120,
  description: null,
  status: 'ACTIVE',
  role: null,
  organizationId: 'org-1',
  vrfId: null,
  zoneId: null,
  vlanGroupId: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  deletedAt: null,
};

const PREFIX_READ_ROW = {
  id: 'prefix-1',
  prefix: '10.0.1.0/24',
  status: 'ACTIVE',
  role: null,
  description: 'storage uplinks',
  zoneId: 'zone-1',
  organizationId: 'org-1',
  vrfId: 'vrf-1',
  parentId: null,
  vlanId: 'vlan-1',
  gatewayIpId: 'ip-1',
  vrrpVipId: null,
  associatedPrefixId: null,
  prefixRoleId: 'role-1',
  bondParameters: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  deletedAt: null,
  vrfName: 'tenant-a',
  zoneName: 'phx-1',
  vlanName: 'storage',
  prefixRoleName: 'Access',
  parentPrefixId: 'prefix-0',
  parentPrefix: '10.0.0.0/16',
  associatedPrefix: null,
  gatewayIpAddress: '10.0.1.1/24',
  vrrpVipAddress: null,
  usedCount: 127,
  childCount: 4,
  ipRangeCount: 1,
};

const IP_ADDRESS_READ_ROW = {
  id: 'ip-1',
  address: '10.100.0.10/16',
  status: 'ACTIVE',
  dnsName: 'gpu-01.lab',
  organizationId: 'org-1',
  vrfId: 'vrf-1',
  interfaceId: 'iface-1',
  natInsideId: 'ip-0',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  deletedAt: null,
  vrfName: 'phx-1-vrf',
  vrfDeletedAt: null,
  organizationName: 'Hydra',
  interfaceName: 'eth0',
  deviceId: 'dev-1',
  deviceName: 'gpu-01',
  deviceRole: 'Server',
  zoneId: 'zone-1',
  zoneName: 'phx-1',
  rackId: null,
  rackName: null,
  natInsideAddress: '192.168.0.10/24',
  parentPrefix: { id: 'prefix-1', prefix: '10.100.0.0/16' },
  natOutside: [{ id: 'ip-2', address: '203.0.113.10/32' }],
};

describe('IPAM raw-SQL list pagination', () => {
  let captured: CapturedSql[];
  let pageRows: unknown[];
  let totalItems: number;
  let prisma: PrismaClient;
  const contextService = { organizationId: 'org-1' } as unknown as ContextService;

  const pageQuery = () => captured.find((c) => c.sql.includes('LIMIT'));
  const isCount = (sql: string) => sql.trimStart().startsWith('SELECT count(*)');
  const countQuery = () => captured.find((c) => isCount(c.sql));

  beforeEach(() => {
    captured = [];
    pageRows = [];
    totalItems = 0;
    const queryRaw = vi.fn((first: TemplateStringsArray, ...rest: unknown[]) => {
      const query = captureSql(first, rest);
      captured.push(query);
      return Promise.resolve(isCount(query.sql) ? [{ count: totalItems }] : pageRows);
    });
    prisma = { $queryRaw: queryRaw } as unknown as PrismaClient;
  });

  it('pages vlans with the default vid then name order and returns the envelope', async () => {
    pageRows = [VLAN_ROW];
    totalItems = 51;

    const result = await new VlanRepository(prisma, contextService).listVlans({ page: 2 });

    expect(pageQuery()?.sql).toContain('ORDER BY v."vid" ASC, v."name" ASC, v."id" ASC');
    expect(pageQuery()?.sql).toContain('LIMIT ? OFFSET ?');
    expect(pageQuery()?.values.slice(-2)).toEqual([50, 50]);
    expect(countQuery()?.sql).toContain('LEFT JOIN "Zone" z ON z.id = v."zoneId"');
    expect(countQuery()?.sql).toContain('WHERE v."organizationId" = ? AND v."deletedAt" IS NULL');
    expect(result.meta).toEqual({ page: 2, pageSize: 50, totalItems: 51, totalPages: 2 });
    expect(result.data).toEqual([expect.objectContaining({ id: 'vlan-1', vid: 120 })]);
  });

  it('matches a numeric vlan search against the vid and escapes like wildcards', async () => {
    await new VlanRepository(prisma, contextService).listVlans({ page: 1, search: '120' });
    await new VlanRepository(prisma, contextService).listVlans({ page: 1, search: '10%_' });

    const [numeric, wildcard] = captured.filter((c) => c.sql.includes('LIMIT'));
    expect(numeric?.sql).toContain('v."vid"::text = ?');
    expect(numeric?.values).toContain('120');
    expect(wildcard?.sql).not.toContain('v."vid"::text');
    expect(wildcard?.values).toContain('%10\\%\\_%');
  });

  it('filters vlans by zone, group, role and every requested tag', async () => {
    await new VlanRepository(prisma, contextService).listVlans({
      page: 1,
      zoneId: 'zone-1',
      vlanGroupId: 'group-1',
      role: 'MANAGEMENT',
      tagId: ['tag-1', 'tag-2'],
    });

    const sql = pageQuery()?.sql ?? '';
    expect(sql).toContain('v."zoneId"::text = ?');
    expect(sql).toContain('v."vlanGroupId"::text = ?');
    expect(sql).toContain('v."role"::text = ?');
    expect(sql).toContain('v.id IN (');
    expect(sql).toContain('HAVING count(*) = ?');
    expect(pageQuery()?.values).toEqual(expect.arrayContaining(['zone-1', 'group-1', 'MANAGEMENT', 'tag-1', 'tag-2']));
  });

  it('applies the filter-bar pills to the joined zone, group and vrf names', async () => {
    await new VlanRepository(prisma, contextService).listVlans({
      page: 1,
      filters: 'zone:eq:phx-1|vlanGroup:neq:access|vrf:contains:tenant|status:eq:ACTIVE',
    });

    const sql = pageQuery()?.sql ?? '';
    expect(sql).toContain('(lower(z."name"::text) = ?)');
    expect(sql).toContain('lower(g."name"::text) IS DISTINCT FROM ?');
    expect(sql).toContain('f."name"::text ILIKE ?');
    expect(sql).toContain('(v."status"::text = ?)');
  });

  it('sorts prefixes by the native cidr column and filters zone-less prefixes', async () => {
    await new PrefixRepository(prisma, contextService).listPrefixes({ page: 1, zoneId: 'null', search: '10.0' });

    expect(pageQuery()?.sql).toContain('ORDER BY p."prefix" ASC, p."id" ASC');
    expect(pageQuery()?.sql).toContain('p."zoneId" IS NULL');
    expect(pageQuery()?.sql).toContain('p."prefix"::text ILIKE ?');
    expect(countQuery()?.sql).toContain('p."zoneId" IS NULL');
  });

  it('filters prefixes to the ones containing an address', async () => {
    await new PrefixRepository(prisma, contextService).listPrefixes({ page: 1, contains: '10.0.1.5' });

    expect(pageQuery()?.sql).toContain('p.prefix >>= ?::inet');
    expect(pageQuery()?.values).toContain('10.0.1.5');
  });

  it('filters prefixes by zone, vrf and status', async () => {
    await new PrefixRepository(prisma, contextService).listPrefixes({
      page: 1,
      zoneId: 'zone-1',
      vrfId: 'vrf-1',
      status: 'ACTIVE',
    });

    expect(pageQuery()?.sql).toContain('p."zoneId" = ?');
    expect(pageQuery()?.sql).toContain('p."vrfId"::text = ?');
    expect(pageQuery()?.sql).toContain('p."status"::text = ?');
    expect(pageQuery()?.values).toEqual(expect.arrayContaining(['zone-1', 'vrf-1', 'ACTIVE']));
  });

  it('filters prefixes by ipam role', async () => {
    await new PrefixRepository(prisma, contextService).listPrefixes({ page: 1, prefixRoleId: 'role-1' });

    expect(pageQuery()?.sql).toContain('p."prefixRoleId"::text = ?');
    expect(pageQuery()?.values).toContain('role-1');
  });

  it('nests prefix relations, the containing prefix and utilization from the joined row', async () => {
    pageRows = [PREFIX_READ_ROW];
    totalItems = 1;

    const result = await new PrefixRepository(prisma, contextService).listPrefixes({ page: 1 });

    expect(pageQuery()?.sql).toContain('LEFT JOIN "Prefix" parent ON parent.id = (');
    expect(pageQuery()?.sql).toContain('c.prefix >> p.prefix');
    expect(result.data[0]).toEqual(
      expect.objectContaining({
        description: 'storage uplinks',
        vrf: { id: 'vrf-1', name: 'tenant-a' },
        zone: { id: 'zone-1', name: 'phx-1' },
        vlan: { id: 'vlan-1', name: 'storage' },
        prefixRole: { id: 'role-1', name: 'Access' },
        parent: { id: 'prefix-0', prefix: '10.0.0.0/16' },
        associatedPrefix: null,
        gatewayIp: { id: 'ip-1', address: '10.0.1.1/24' },
        vrrpVip: null,
        utilization: { used: 127, size: '254', percent: 50 },
        childCount: 4,
        ipRangeCount: 1,
      }),
    );
  });

  it('narrows prefixes to the children of one prefix in its vrf', async () => {
    await new PrefixRepository(prisma, contextService).listPrefixes({ page: 1, withinPrefixId: 'prefix-0' });

    expect(pageQuery()?.sql).toContain('w."vrfId" IS NOT DISTINCT FROM p."vrfId"');
    expect(pageQuery()?.sql).toContain('p.prefix << w.prefix');
    expect(pageQuery()?.values).toContain('prefix-0');
  });

  it('filters prefixes by every requested tag and the filter-bar pills', async () => {
    await new PrefixRepository(prisma, contextService).listPrefixes({
      page: 1,
      tagId: ['tag-1'],
      filters: 'vrf:eq:tenant-a|vlan:contains:stor|role:eq:Access',
    });

    const sql = pageQuery()?.sql ?? '';
    expect(sql).toContain('p.id IN (');
    expect(sql).toContain('(lower(v."name"::text) = ?)');
    expect(sql).toContain('vlan."name"::text ILIKE ?');
    expect(sql).toContain('(lower(role."name"::text) = ?)');
    expect(pageQuery()?.values).toEqual(expect.arrayContaining(['tag-1', 'tenant-a', 'access']));
  });

  it('names the zctrl on each vrrp binding of a prefix', async () => {
    pageRows = [{ bridgeId: 'zctrl-1', bridgeName: 'spoke-a', iface: 'eth0.100' }];

    const bindings = await new PrefixRepository(prisma, contextService).listPrefixVrrpBindings('prefix-1');

    expect(captured[0]?.sql).toContain('d.name AS "bridgeName"');
    expect(bindings).toEqual([{ bridgeId: 'zctrl-1', iface: 'eth0.100', bridge: { id: 'zctrl-1', name: 'spoke-a' } }]);
  });

  it('matches the prefix search against the description too', async () => {
    await new PrefixRepository(prisma, contextService).listPrefixes({ page: 1, search: 'uplink' });

    expect(pageQuery()?.sql).toContain('p."description"::text ILIKE ?');
  });

  it('applies the requested ip address sort and page size', async () => {
    await new IpAddressRepository(prisma, contextService).listIpAddresses({
      page: 3,
      pageSize: 25,
      sort: 'dnsName:desc',
    });

    expect(pageQuery()?.sql).toContain('ORDER BY ip."dnsName" DESC NULLS LAST, ip."id" ASC');
    expect(pageQuery()?.values.slice(-2)).toEqual([25, 50]);
  });

  it('searches ip ranges by bounds and purpose', async () => {
    await new IpRangeRepository(prisma, contextService).listIpRanges({ page: 1, search: 'dhcp' });

    expect(pageQuery()?.sql).toContain('r."start"::text ILIKE ?');
    expect(pageQuery()?.sql).toContain('r."end"::text ILIKE ?');
    expect(pageQuery()?.sql).toContain('r."purpose"::text ILIKE ?');
    expect(pageQuery()?.sql).toContain('ORDER BY r."start" ASC, r."id" ASC');
  });

  it('filters ip ranges by related names from the filter pills', async () => {
    await new IpRangeRepository(prisma, contextService).listIpRanges({
      page: 1,
      filters: 'zone:eq:lab|role:eq:Access|prefix:contains:10.0',
    });

    expect(pageQuery()?.sql).toContain('lower(z."name"::text) = ?');
    expect(pageQuery()?.sql).toContain('lower(role."name"::text) = ?');
    expect(pageQuery()?.sql).toContain('p."prefix"::text ILIKE ?');
    expect(pageQuery()?.values).toEqual(expect.arrayContaining(['lab', 'access']));
  });

  it('filters ip ranges by zone, role and every requested tag', async () => {
    await new IpRangeRepository(prisma, contextService).listIpRanges({
      page: 1,
      zoneId: 'zone-1',
      roleId: 'role-1',
      tagId: ['tag-1', 'tag-2'],
    });

    expect(pageQuery()?.sql).toContain('r."zoneId"::text = ?');
    expect(pageQuery()?.sql).toContain('r."roleId"::text = ?');
    expect(pageQuery()?.sql).toContain('r.id IN (');
    expect(pageQuery()?.values).toEqual(expect.arrayContaining(['zone-1', 'role-1', 'tag-1', 'tag-2', 'IP_RANGE']));
    expect(countQuery()?.sql).toContain('r.id IN (');
  });

  it('reads ip ranges with nested relations, size and used count', async () => {
    pageRows = [
      {
        id: 'range-1',
        start: '10.0.0.10/24',
        end: '10.0.0.19/24',
        status: 'ACTIVE',
        purpose: 'dhcp',
        organizationId: 'org-1',
        prefixId: 'prefix-1',
        vrfId: 'vrf-1',
        zoneId: null,
        roleId: 'role-1',
        prefix: '10.0.0.0/24',
        vrfName: 'blue',
        zoneName: null,
        roleName: 'Access',
        usedCount: 3,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
        deletedAt: null,
      },
    ];
    totalItems = 1;

    const result = await new IpRangeRepository(prisma, contextService).listIpRanges({ page: 1 });

    expect(pageQuery()?.sql).toContain('LEFT JOIN "Prefix" p ON p.id = r."prefixId"');
    expect(pageQuery()?.sql).toContain('LEFT JOIN "IpamPrefixVlanRole" role ON role.id = r."roleId"');
    expect(result.data[0]).toMatchObject({
      prefix: { id: 'prefix-1', prefix: '10.0.0.0/24' },
      vrf: { id: 'vrf-1', name: 'blue' },
      zone: null,
      role: { id: 'role-1', name: 'Access' },
      size: '10',
      usedCount: 3,
    });
  });

  it('counts an ipv6 range size past the safe integer range', async () => {
    pageRows = [
      {
        id: 'range-6',
        start: '2001:db8::/64',
        end: '2001:db8::ffff:ffff:ffff:ffff/64',
        status: 'ACTIVE',
        purpose: null,
        organizationId: 'org-1',
        prefixId: 'prefix-6',
        vrfId: null,
        zoneId: null,
        roleId: null,
        prefix: '2001:db8::/64',
        vrfName: null,
        zoneName: null,
        roleName: null,
        usedCount: 0,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
        deletedAt: null,
      },
    ];

    const result = await new IpRangeRepository(prisma, contextService).listIpRanges({ page: 1 });

    expect(result.data[0].size).toBe('18446744073709551616');
  });

  it('maps an ip address row to nested vrf, interface, device, nat and parent prefix summaries', async () => {
    pageRows = [IP_ADDRESS_READ_ROW];
    totalItems = 1;

    const result = await new IpAddressRepository(prisma, contextService).listIpAddresses({ page: 1 });

    expect(result.data[0]).toMatchObject({
      vrf: { id: 'vrf-1', name: 'phx-1-vrf' },
      organization: { id: 'org-1', name: 'Hydra' },
      interface: {
        id: 'iface-1',
        name: 'eth0',
        device: { id: 'dev-1', name: 'gpu-01', role: 'Server', zone: { id: 'zone-1', name: 'phx-1' }, rack: null },
      },
      natInside: { id: 'ip-0', address: '192.168.0.10/24' },
      natOutside: [{ id: 'ip-2', address: '203.0.113.10/32' }],
      parentPrefix: { id: 'prefix-1', prefix: '10.100.0.0/16' },
    });
  });

  it('leaves the interface null when the address is unassigned', async () => {
    pageRows = [{ ...IP_ADDRESS_READ_ROW, interfaceId: null, deviceId: null, natInsideId: null }];
    totalItems = 1;

    const result = await new IpAddressRepository(prisma, contextService).listIpAddresses({ page: 1 });

    expect(result.data[0]).toMatchObject({ interface: null, natInside: null });
  });

  it('picks the most specific containing prefix in the same vrf as the parent prefix', async () => {
    await new IpAddressRepository(prisma, contextService).listIpAddresses({ page: 1 });

    expect(pageQuery()?.sql).toContain('c."vrfId" IS NOT DISTINCT FROM ip."vrfId"');
    expect(pageQuery()?.sql).toContain('c.prefix >>= ip.address');
    expect(pageQuery()?.sql).toContain('ORDER BY masklen(c.prefix) DESC');
  });

  it('filters ip addresses by zone, device, interface, nat inside and tags', async () => {
    await new IpAddressRepository(prisma, contextService).listIpAddresses({
      page: 1,
      zoneId: 'zone-1',
      deviceId: 'dev-1',
      interfaceId: 'iface-1',
      natInsideId: 'ip-0',
      tagId: ['tag-1'],
    });

    const sql = pageQuery()?.sql;
    expect(sql).toContain('d."zoneId" = ?');
    expect(sql).toContain('d.id = ?');
    expect(sql).toContain('ip."interfaceId" = ?');
    expect(sql).toContain('ip."natInsideId" = ?');
    expect(sql).toContain('ip.id IN (');
    expect(pageQuery()?.values).toEqual(expect.arrayContaining(['zone-1', 'dev-1', 'iface-1', 'ip-0', 'tag-1']));
  });

  it('joins the parent prefix only when its filter pill is set', async () => {
    const repository = new IpAddressRepository(prisma, contextService);
    await repository.listIpAddresses({ page: 1 });
    const withoutPill = pageQuery()?.sql;
    captured = [];
    await repository.listIpAddresses({ page: 1, filters: 'prefix:eq:10.100.0.0/16' });

    expect(withoutPill).not.toContain('LEFT JOIN "Prefix" pp');
    expect(pageQuery()?.sql).toContain('LEFT JOIN "Prefix" pp');
    expect(pageQuery()?.sql).toContain('lower(pp."prefix"::text) = ?');
  });

  it('filters ip addresses by vrf, zone and device names from the filter pills', async () => {
    await new IpAddressRepository(prisma, contextService).listIpAddresses({
      page: 1,
      filters: 'vrf:eq:phx-1-vrf|zone:eq:phx-1|device:contains:gpu',
    });

    const sql = pageQuery()?.sql;
    expect(sql).toContain('lower(v."name"::text) = ?');
    expect(sql).toContain('lower(z."name"::text) = ?');
    expect(sql).toContain('d."name"::text ILIKE ?');
  });

  it('narrows ip addresses to the network and vrf of one prefix', async () => {
    await new IpAddressRepository(prisma, contextService).listIpAddresses({ page: 1, prefixId: 'prefix-1' });

    expect(pageQuery()?.sql).toContain('p."vrfId" IS NOT DISTINCT FROM ip."vrfId"');
    expect(pageQuery()?.sql).toContain('ip.address <<= p.prefix');
    expect(pageQuery()?.values).toContain('prefix-1');
  });

  it('narrows ip addresses to the bounds and vrf of one ip range', async () => {
    await new IpAddressRepository(prisma, contextService).listIpAddresses({ page: 1, ipRangeId: 'range-1' });

    expect(pageQuery()?.sql).toContain('FROM "IpRange" r');
    expect(pageQuery()?.sql).toContain('ip."vrfId" IS NOT DISTINCT FROM r."vrfId"');
    expect(pageQuery()?.sql).toContain('BETWEEN host(r.start)::inet AND host(r."end")::inet');
    expect(pageQuery()?.values).toContain('range-1');
  });
});

describe('IPAM Prisma list pagination', () => {
  it('scopes vrfs to the organization and searches name, rd and description', async () => {
    const vrf = { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0) };
    const repo = new VrfRepository(
      { vrf } as unknown as PrismaClient,
      { organizationId: 'org-1' } as unknown as ContextService,
    );

    const result = await repo.listVrfs({ page: 1, search: 'blue' });

    expect(vrf.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        deletedAt: null,
        AND: [
          {
            OR: [
              { name: { contains: 'blue', mode: 'insensitive' } },
              { rd: { contains: 'blue', mode: 'insensitive' } },
              { description: { contains: 'blue', mode: 'insensitive' } },
            ],
          },
        ],
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      skip: 0,
      take: 50,
      include: expect.objectContaining({ organization: expect.any(Object), _count: expect.any(Object) }),
    });
    expect(result).toEqual({ data: [], meta: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 } });
  });

  it('narrows vrfs to the tagged ids and the zone named in the filter pills', async () => {
    const vrf = { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0) };
    const repo = new VrfRepository(
      { vrf } as unknown as PrismaClient,
      { organizationId: 'org-1' } as unknown as ContextService,
    );

    await repo.listVrfs({ page: 1, zoneId: 'zone-1', filters: 'zone:eq:phx-1' }, ['vrf-1']);

    const { where } = vrf.findMany.mock.calls[0][0];
    expect(where).toMatchObject({ organizationId: 'org-1', id: { in: ['vrf-1'] } });
    expect(JSON.stringify(where.AND)).toContain('"zoneId":"zone-1"');
    expect(JSON.stringify(where.AND)).toContain('"zone":{"name"');
  });

  it('pages ipam roles by name', async () => {
    const ipamPrefixVlanRole = {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    };
    const repo = new IpamRoleRepository({ ipamPrefixVlanRole } as unknown as PrismaClient);

    await repo.listPage({ page: 2, pageSize: 10, sort: 'weight:desc' }, 'org-1');

    expect(ipamPrefixVlanRole.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {},
        orderBy: [{ weight: 'desc' }, { name: 'asc' }, { id: 'asc' }],
        skip: 10,
        take: 10,
      }),
    );
  });
});
