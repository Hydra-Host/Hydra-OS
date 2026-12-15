import { Prisma } from '@repo/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  deriveGatewayIpForSubnet,
  NetrisVpcService,
  netrisVpcSitesLockKey,
  selectNextVpcSubnet,
} from '../netris-vpc.service';

describe('NetrisVpcService subnet selection helpers', () => {
  it('returns the requested subnet when zone has no existing VPC subnets', () => {
    const subnet = selectNextVpcSubnet({
      allocationCidr: '172.16.0.0/12',
      requestedSubnetCidr: '172.16.0.0/21',
      usedSubnetCidrs: [],
    });

    expect(subnet).toBe('172.16.0.0/21');
  });

  it('advances to the next subnet when the requested subnet is already used in the zone', () => {
    const subnet = selectNextVpcSubnet({
      allocationCidr: '172.16.0.0/12',
      requestedSubnetCidr: '172.16.0.0/21',
      usedSubnetCidrs: ['172.16.0.0/21', '172.16.8.0/21'],
    });

    expect(subnet).toBe('172.16.16.0/21');
  });

  it('derives gateway ip from the configured gateway host offset', () => {
    const gatewayIp = deriveGatewayIpForSubnet({
      requestedSubnetCidr: '172.16.0.0/21',
      requestedGatewayIp: '172.16.0.1',
      allocatedSubnetCidr: '172.16.16.0/21',
    });

    expect(gatewayIp).toBe('172.16.16.1');
  });

  it('throws when no subnets remain in the allocation pool', () => {
    expect(() =>
      selectNextVpcSubnet({
        allocationCidr: '10.0.0.0/30',
        requestedSubnetCidr: '10.0.0.0/31',
        usedSubnetCidrs: ['10.0.0.0/31', '10.0.0.2/31'],
      }),
    ).toThrow(/No available/);
  });
});

describe('NetrisVpcService create (ensureVpc)', () => {
  // Netris rejects a vnet name longer than 41 chars: "Data too long for column 'name' at row 1".
  const NETRIS_VNET_NAME_LIMIT = 41;
  const ORG_NAME = 'org-with-a-long-name';

  const CLUSTER_ID = 'cluster-1';
  const ORGANIZATION_ID = 'org-1';
  const ZONE_ID = 'zone-1';

  let insertCalls: { sql: string; params: unknown[] }[];
  let txClusterUpdate: ReturnType<typeof vi.fn>;

  function makeService(mappedSiteId: number | null = 1) {
    insertCalls = [];
    txClusterUpdate = vi.fn().mockResolvedValue({});
    const tx = {
      $queryRawUnsafe: vi.fn(async () => (mappedSiteId === null ? [] : [{ netrisId: mappedSiteId }])),
      $executeRawUnsafe: vi.fn(async (sql: string, ...params: unknown[]) => {
        insertCalls.push({ sql, params });
        return 1;
      }),
      cluster: { update: txClusterUpdate },
    };

    const db = {
      $queryRawUnsafe: vi.fn(async (sql: string) => {
        if (sql.includes('SELECT netris_tenant_id')) return [];
        if (sql.includes('FROM plugin_netris.vpc v')) return [];
        if (sql.includes('RETURNING id')) return [{ id: 'x' }];
        return [];
      }),
      $executeRawUnsafe: vi.fn().mockResolvedValue(1),
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
      organization: { findUnique: vi.fn().mockResolvedValue({ name: ORG_NAME }) },
      zone: { findUnique: vi.fn().mockResolvedValue({ uuidSuffix: 'aaaaa' }) },
      ipamPrefixVlanRole: { findUnique: vi.fn().mockResolvedValue({ id: 'role-x' }) },
      tag: { findFirst: vi.fn().mockResolvedValue({ id: 'tag-x' }) },
      tagAssignment: { upsert: vi.fn().mockResolvedValue(undefined) },
      vrf: { create: vi.fn().mockResolvedValue({ id: 'vrf-1' }) },
      gateway: { create: vi.fn().mockResolvedValue({ id: 'gw-1' }) },
      cluster: { update: vi.fn().mockResolvedValue({}) },
    };

    const netris = {
      createTenant: vi.fn().mockResolvedValue({ data: { id: 11 } }),
      createVpc: vi.fn().mockResolvedValue({ data: { id: 12 } }),
      createVnet: vi.fn().mockImplementation(async (vnetData: { name: string }) => {
        if (vnetData.name.length > NETRIS_VNET_NAME_LIMIT) {
          throw new Error("Data too long for column 'name' at row 1");
        }
        return { data: [{ id: 13 }] };
      }),
      createAcl: vi.fn().mockResolvedValue({ id: 14 }),
      createAllocation: vi.fn().mockResolvedValue({ data: { id: 15 } }),
      createSubnet: vi.fn().mockResolvedValue({ data: { id: 16 } }),
      getSites: vi.fn().mockResolvedValue({ data: [{ id: 1, name: 'S-aaaaa' }] }),
      deleteTenant: vi.fn(),
      deleteVpc: vi.fn(),
      deleteVnet: vi.fn(),
      deleteAcl: vi.fn(),
      deleteAllocation: vi.fn(),
      deleteSubnet: vi.fn(),
    };

    const service = Reflect.construct(NetrisVpcService, [
      db,
      { allocationCidr: '172.16.0.0/12', subnetCidr: '172.16.0.0/21', gatewayIp: '172.16.0.1' },
      netris,
    ]);
    return { service, db, netris };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('names the VNET after the Netris tenant and VPC ids, short enough for Netris to store', async () => {
    const { service, netris } = makeService();

    await service.ensureVpc(CLUSTER_ID, ORGANIZATION_ID, ZONE_ID);

    expect(netris.createVnet).toHaveBeenCalledTimes(1);
    const vnetData = netris.createVnet.mock.calls[0][0] as { name: string; tags: string[] };
    expect(vnetData.name).toBe('11-12');
    expect(vnetData.name.length).toBeLessThanOrEqual(NETRIS_VNET_NAME_LIMIT);
  });

  it('keeps the per-VNET UUID only in the tags entry and mirrors the short name in portTags', async () => {
    const { service, netris } = makeService();

    await service.ensureVpc(CLUSTER_ID, ORGANIZATION_ID, ZONE_ID);

    const vnetData = netris.createVnet.mock.calls[0][0] as {
      name: string;
      tags: string[];
      portTags: { name: string; accessMode: boolean }[];
    };
    expect(vnetData.tags).toHaveLength(1);
    expect(vnetData.tags[0]).toMatch(/^12-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(vnetData.tags[0]).not.toContain(vnetData.name);
    expect(vnetData.portTags).toEqual([{ name: '11-12', accessMode: true }]);
  });

  it('leaves the VPC name and the default-permit ACL name untouched', async () => {
    const { service, netris } = makeService();

    await service.ensureVpc(CLUSTER_ID, ORGANIZATION_ID, ZONE_ID);

    const vpcData = netris.createVpc.mock.calls[0][0] as { name: string };
    expect(vpcData.name.startsWith(`${ORG_NAME}-`)).toBe(true);

    const aclData = netris.createAcl.mock.calls[0][0] as { name: string };
    expect(aclData.name).toBe(`${ORG_NAME}-default-permit`);
  });

  it('persists the plugin row with the Netris ids and points the cluster at the Netris VPC', async () => {
    const { service } = makeService();

    const row = await service.ensureVpc(CLUSTER_ID, ORGANIZATION_ID, ZONE_ID);

    const insert = insertCalls.find(({ sql }) => sql.startsWith('INSERT INTO plugin_netris.vpc'));
    expect(insert).toBeDefined();
    // positional args: $3 netrisTenantId, $4 netrisVpcId, $5 netrisVnetId
    expect(insert!.params[2]).toBe(11);
    expect(insert!.params[3]).toBe(12);
    expect(insert!.params[4]).toBe(13);
    expect(insert!.params[0]).toBe(CLUSTER_ID);
    expect(insert!.params[1]).toBe(ORGANIZATION_ID);

    expect(txClusterUpdate).toHaveBeenCalledWith({
      where: { id: CLUSTER_ID },
      data: { providerClusterId: '12' },
    });
    expect(row).toEqual({
      netrisTenantId: 11,
      netrisVpcId: 12,
      netrisVnetId: 13,
      vrfId: 'vrf-1',
      allocationPrefixId: 'x',
      subnetPrefixId: 'x',
      gatewayId: 'gw-1',
      gatewayIpId: 'x',
    });
  });

  it('does not roll the tenant back when every Netris create succeeds', async () => {
    const { service, netris } = makeService();

    await service.ensureVpc(CLUSTER_ID, ORGANIZATION_ID, ZONE_ID);

    expect(netris.deleteTenant).not.toHaveBeenCalled();
    expect(netris.deleteVpc).not.toHaveBeenCalled();
    expect(netris.deleteVnet).not.toHaveBeenCalled();
  });

  it.each([
    ['moved to another site', 2],
    ['dropped', null],
  ])('rolls back and writes no VPC row when the site mapping was %s while the VPC was created', async (_label, mapped) => {
    const { service, netris } = makeService(mapped);

    await expect(service.ensureVpc(CLUSTER_ID, ORGANIZATION_ID, ZONE_ID)).rejects.toThrow(
      `Zone ${ZONE_ID} was remapped from Netris site 1`,
    );

    expect(insertCalls.map(({ sql }) => sql)).toEqual(['SELECT pg_advisory_xact_lock(hashtext($1))']);
    expect(insertCalls[0]?.params).toEqual([`netris-zone-site:${ZONE_ID}`]);
    expect(txClusterUpdate).not.toHaveBeenCalled();
    expect(netris.deleteTenant).toHaveBeenCalledWith(11);
  });

  it('rolls the tenant back when a Netris create fails mid-flow', async () => {
    const { service, netris } = makeService();
    // Pins the rollback path itself; the happy-path stub already rejects over-bound names.
    netris.createVnet.mockRejectedValue(new Error("Data too long for column 'name' at row 1"));

    await expect(service.ensureVpc(CLUSTER_ID, ORGANIZATION_ID, ZONE_ID)).rejects.toThrow(
      /Data too long for column 'name'/,
    );

    expect(netris.deleteTenant).toHaveBeenCalledWith(11);
  });
});

const VPC_ROW = {
  netrisTenantId: 10,
  netrisVpcId: 20,
  netrisVnetId: 30,
  vrfId: 'vrf-1',
  allocationPrefixId: 'prefix-alloc-1',
  subnetPrefixId: 'prefix-1',
  gatewayId: 'gw-1',
  gatewayIpId: 'gwip-1',
};
const SITE_A = { id: 1, name: 'S-aaaaa' };
const SITE_C = { id: 3, name: 'S-ccccc' };

function makeService(opts: {
  loadResults?: unknown[][];
  orgRows?: unknown[];
  tenantCount?: number | Error;
  subnets?: { id: number; sites: { id: number; name: string }[] }[];
  vnetSites?: { id: number; name: string }[];
  uuidSuffix?: string | null;
  storedSiteId?: number;
}) {
  const loadResults = [...(opts.loadResults ?? [[]])];
  const tx = {
    $executeRawUnsafe: vi.fn().mockResolvedValue(1),
    cluster: { update: vi.fn().mockResolvedValue(undefined) },
  };
  const db = {
    $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
    $executeRawUnsafe: vi.fn().mockResolvedValue(1),
    $queryRawUnsafe: vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('count(DISTINCT')) {
        if (opts.tenantCount instanceof Error) throw opts.tenantCount;
        return [{ n: opts.tenantCount ?? 1 }];
      }
      if (sql.includes('WHERE organization_id = $1 ORDER BY')) return opts.orgRows ?? [];
      if (sql.includes('FROM plugin_netris.zone_site')) {
        return opts.storedSiteId === undefined ? [] : [{ netrisId: opts.storedSiteId }];
      }
      return loadResults.shift() ?? [];
    }),
    zone: {
      findUnique: vi
        .fn()
        .mockResolvedValue(opts.uuidSuffix === undefined ? { uuidSuffix: 'ccccc' } : { uuidSuffix: opts.uuidSuffix }),
    },
  };
  const subnets = opts.subnets ?? [{ id: 50, sites: [SITE_A] }];
  const netris = {
    getSites: vi.fn().mockResolvedValue({ data: [SITE_A, SITE_C, { id: 9, name: 'zone-c' }] }),
    getSubnets: vi.fn().mockResolvedValue({ data: subnets.map((s) => ({ ...s, name: 'Default North South' })) }),
    updateSubnet: vi.fn().mockResolvedValue(undefined),
    getVnetById: vi.fn().mockResolvedValue({ data: { id: 30, name: 'vnet', sites: opts.vnetSites ?? [SITE_A] } }),
    updateVnet: vi.fn().mockResolvedValue(undefined),
    createTenant: vi.fn(),
  };
  const service = Reflect.construct(NetrisVpcService, [db, {}, netris]);
  const create = vi.fn().mockResolvedValue(VPC_ROW);
  Reflect.set(service, 'create', create);
  const logger = Reflect.get(service, 'logger');
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  vi.spyOn(logger, 'log').mockImplementation(() => undefined);
  return { service, db, tx, netris, create, warn };
}

const insertCalls = (tx: { $executeRawUnsafe: ReturnType<typeof vi.fn> }) =>
  tx.$executeRawUnsafe.mock.calls.filter(([sql]) => String(sql).startsWith('INSERT INTO plugin_netris.vpc'));

describe('NetrisVpcService.resolveNetrisSite', () => {
  it('finds the site by its stored id whatever its name, without reading the zone', async () => {
    const { service, db } = makeService({ storedSiteId: 9, uuidSuffix: 'ccccc' });

    await expect(service.resolveNetrisSite('zone-c')).resolves.toEqual({ id: 9, name: 'zone-c' });
    expect(db.zone.findUnique).not.toHaveBeenCalled();
    expect(db.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('throws when the stored id is not a site Netris lists, even if the name would match', async () => {
    const { service, db } = makeService({ storedSiteId: 404, uuidSuffix: 'ccccc' });

    await expect(service.resolveNetrisSite('zone-c')).rejects.toThrow('Netris site 404 mapped to zone zone-c not found');
    expect(db.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('falls back to S-<uuidSuffix> for an unmapped zone and stores the id it found', async () => {
    const { service, db } = makeService({ uuidSuffix: 'ccccc' });

    await expect(service.resolveNetrisSite('zone-c')).resolves.toEqual(SITE_C);
    expect(db.zone.findUnique).toHaveBeenCalledWith({ where: { id: 'zone-c' }, select: { uuidSuffix: true } });
    expect(db.$executeRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO plugin_netris.zone_site'),
      'zone-c',
      SITE_C.id,
    );
  });

  it('throws a named error when an unmapped zone has no uuidSuffix', async () => {
    const { service } = makeService({ uuidSuffix: null });

    await expect(service.resolveNetrisSite('zone-c')).rejects.toThrow(
      'Zone zone-c has no uuidSuffix; cannot derive its Netris names',
    );
  });

  it('names the site it tried and stores nothing when Netris has no such site', async () => {
    const { service, db } = makeService({ uuidSuffix: 'zzzzz' });

    await expect(service.resolveNetrisSite('zone-z')).rejects.toThrow('No Netris site "S-zzzzz" for zone zone-z');
    expect(db.$executeRawUnsafe).not.toHaveBeenCalled();
  });
});

describe('NetrisVpcService.ensureVpc', () => {
  it('returns the existing row without looking at the org', async () => {
    const { service, db, create } = makeService({ loadResults: [[VPC_ROW]] });

    await expect(service.ensureVpc('cluster-c', 'org-1', 'zone-c')).resolves.toEqual(VPC_ROW);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('reuses the org row in a new zone without creating a tenant', async () => {
    const { service, tx, netris, create } = makeService({
      loadResults: [[], [VPC_ROW]],
      orgRows: [{ ...VPC_ROW, sourceClusterId: 'cluster-a' }],
      subnets: [{ id: 50, sites: [SITE_A, SITE_C] }],
      vnetSites: [SITE_A, SITE_C],
    });

    await expect(service.ensureVpc('cluster-c', 'org-1', 'zone-c')).resolves.toEqual(VPC_ROW);

    expect(tx.$executeRawUnsafe.mock.calls[0]).toEqual([
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      netrisVpcSitesLockKey(20),
    ]);
    const inserts = insertCalls(tx);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].slice(1)).toEqual(['cluster-c', 'org-1', 'cluster-a']);
    expect(tx.cluster.update).toHaveBeenCalledWith({ where: { id: 'cluster-c' }, data: { providerClusterId: '20' } });
    expect(netris.updateSubnet).not.toHaveBeenCalled();
    expect(netris.updateVnet).not.toHaveBeenCalled();
    expect(netris.createTenant).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('adds the site to the subnet only when only the subnet lacks it', async () => {
    const { service, netris } = makeService({
      loadResults: [[], [VPC_ROW]],
      orgRows: [{ ...VPC_ROW, sourceClusterId: 'cluster-a' }],
      subnets: [{ id: 50, sites: [SITE_A] }],
      vnetSites: [SITE_A, SITE_C],
    });

    await service.ensureVpc('cluster-c', 'org-1', 'zone-c');

    expect(netris.updateSubnet).toHaveBeenCalledWith(50, expect.objectContaining({ sites: [SITE_A, SITE_C] }));
    expect(netris.updateVnet).not.toHaveBeenCalled();
  });

  it('adds the site to the vnet only when only the vnet lacks it', async () => {
    const { service, netris } = makeService({
      loadResults: [[], [VPC_ROW]],
      orgRows: [{ ...VPC_ROW, sourceClusterId: 'cluster-a' }],
      subnets: [{ id: 50, sites: [SITE_A, SITE_C] }],
      vnetSites: [SITE_A],
    });

    await service.ensureVpc('cluster-c', 'org-1', 'zone-c');

    expect(netris.updateSubnet).not.toHaveBeenCalled();
    expect(netris.updateVnet).toHaveBeenCalledWith(30, { sites: [SITE_A, SITE_C] });
  });

  it('adds the site to both the subnet and the vnet', async () => {
    const { service, netris } = makeService({
      loadResults: [[], [VPC_ROW]],
      orgRows: [{ ...VPC_ROW, sourceClusterId: 'cluster-a' }],
    });

    await service.ensureVpc('cluster-c', 'org-1', 'zone-c');

    expect(netris.updateSubnet).toHaveBeenCalledTimes(1);
    expect(netris.updateVnet).toHaveBeenCalledWith(30, { sites: [SITE_A, SITE_C] });
  });

  it('writes no row when the Netris VPC has no subnet', async () => {
    const { service, tx } = makeService({
      loadResults: [[]],
      orgRows: [{ ...VPC_ROW, sourceClusterId: 'cluster-a' }],
      subnets: [],
    });

    await expect(service.ensureVpc('cluster-c', 'org-1', 'zone-c')).rejects.toThrow('Netris VPC 20 has no subnet');
    expect(insertCalls(tx)).toHaveLength(0);
    expect(tx.cluster.update).not.toHaveBeenCalled();
  });

  it('writes no row when a Netris site update fails', async () => {
    const { service, tx, netris } = makeService({
      loadResults: [[]],
      orgRows: [{ ...VPC_ROW, sourceClusterId: 'cluster-a' }],
    });
    netris.updateSubnet.mockRejectedValue(new Error('netris down'));

    await expect(service.ensureVpc('cluster-c', 'org-1', 'zone-c')).rejects.toThrow('netris down');
    expect(insertCalls(tx)).toHaveLength(0);
  });

  it('creates a VPC only when the org has no row', async () => {
    const { service, db, create, warn } = makeService({ loadResults: [[]], orgRows: [] });

    await expect(service.ensureVpc('cluster-c', 'org-1', 'zone-c')).resolves.toEqual(VPC_ROW);
    expect(create).toHaveBeenCalledWith('cluster-c', 'org-1', 'zone-c');
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns when a create leaves the org with several tenants', async () => {
    const { service, warn } = makeService({ loadResults: [[]], orgRows: [], tenantCount: 2 });

    await service.ensureVpc('cluster-c', 'org-1', 'zone-c');

    expect(warn).toHaveBeenCalledWith(
      'Org org-1 has 2 Netris tenants; a concurrent first attach may have created a duplicate',
    );
  });

  it('does not fail the attach when the tenant check fails', async () => {
    const { service } = makeService({ loadResults: [[]], orgRows: [], tenantCount: new Error('db blip') });

    await expect(service.ensureVpc('cluster-c', 'org-1', 'zone-c')).resolves.toEqual(VPC_ROW);
  });

  it('reloads the row when a concurrent attach wrote it first', async () => {
    const { service, create } = makeService({ loadResults: [[], [VPC_ROW]], orgRows: [] });
    create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('unique', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['cluster_id'] },
      }),
    );

    await expect(service.ensureVpc('cluster-c', 'org-1', 'zone-c')).resolves.toEqual(VPC_ROW);
  });
});

describe('NetrisVpcService rollback', () => {
  let db: {
    gateway: { delete: ReturnType<typeof vi.fn> };
    tagAssignment: { deleteMany: ReturnType<typeof vi.fn> };
    $executeRawUnsafe: ReturnType<typeof vi.fn>;
    ipAddress: { update: ReturnType<typeof vi.fn> };
    vrf: { update: ReturnType<typeof vi.fn> };
  };
  let service: NetrisVpcService;

  beforeEach(() => {
    db = {
      gateway: { delete: vi.fn().mockResolvedValue({}) },
      tagAssignment: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      $executeRawUnsafe: vi.fn().mockResolvedValue(1),
      ipAddress: { update: vi.fn().mockResolvedValue({}) },
      vrf: { update: vi.fn().mockResolvedValue({}) },
    };
    const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn() };
    service = Reflect.construct(NetrisVpcService, [db, {}, {}]);
    Reflect.set(service, 'logger', logger);
  });

  it('deletes each prefix tag assignments before that prefix soft-delete during rollback', async () => {
    const order: string[] = [];
    db.tagAssignment.deleteMany.mockImplementation(async (args: { where: { objectId: string } }) => {
      order.push(`tags:${args.where.objectId}`);
      return { count: 1 };
    });
    db.$executeRawUnsafe.mockImplementation(async (_sql: string, id: string) => {
      order.push(`prefix:${id}`);
      return 1;
    });

    await service['rollback']({
      gatewayId: 'gw-1',
      subnetPrefixId: 'prefix-subnet',
      allocationPrefixId: 'prefix-alloc',
      gatewayIpId: 'gwip-1',
      vrfId: 'vrf-1',
    });

    expect(order).toEqual(
      ['prefix:prefix-subnet', 'prefix:prefix-alloc'].flatMap((p) => [`tags:${p.split(':')[1]}`, p]),
    );
    expect(db.tagAssignment.deleteMany).toHaveBeenNthCalledWith(1, {
      where: { objectType: 'PREFIX', objectId: 'prefix-subnet' },
    });
    expect(db.tagAssignment.deleteMany).toHaveBeenNthCalledWith(2, {
      where: { objectType: 'PREFIX', objectId: 'prefix-alloc' },
    });
  });

  it('tears down the local IPAM rows in order: gateway, prefixes, gateway IP, VRF', async () => {
    const order: string[] = [];
    db.gateway.delete.mockImplementation(async () => (order.push('gateway'), {}));
    db.$executeRawUnsafe.mockImplementation(async (_sql: string, id: string) => (order.push(`prefix:${id}`), 1));
    db.ipAddress.update.mockImplementation(async () => (order.push('gatewayIp'), {}));
    db.vrf.update.mockImplementation(async () => (order.push('vrf'), {}));

    await service['rollback']({
      gatewayId: 'gw-1',
      subnetPrefixId: 'prefix-subnet',
      allocationPrefixId: 'prefix-alloc',
      gatewayIpId: 'gwip-1',
      vrfId: 'vrf-1',
    });

    expect(order[0]).toBe('gateway');
    expect(order.slice(-2)).toEqual(['gatewayIp', 'vrf']);
    expect(order).toContain('prefix:prefix-subnet');
    expect(order).toContain('prefix:prefix-alloc');
  });

  it('never re-throws a failing teardown step', async () => {
    db.tagAssignment.deleteMany.mockRejectedValue(new Error('tag delete boom'));
    db.ipAddress.update.mockRejectedValue(new Error('ip update boom'));

    await expect(
      service['rollback']({
        subnetPrefixId: 'prefix-subnet',
        allocationPrefixId: 'prefix-alloc',
        gatewayIpId: 'gwip-1',
      }),
    ).resolves.toBeUndefined();
  });
});
