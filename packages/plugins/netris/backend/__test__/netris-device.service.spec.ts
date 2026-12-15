import { allocateIpInPrefix } from '@repo/ipam';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DefaultHostConfigMissingException } from '../default-host-config-missing.exception';
import { NetrisDeviceService } from '../netris-device.service';
import {
  createStatefulNetrisDb,
  DEFAULT_PREFIX_ID,
  DEFAULT_PREFIX_ORG,
  DEVICE_ID,
  NAT_PREFIX_ID,
  stubNetrisSide,
  VPC_PREFIX_ID,
  VPC_ROW,
  ZONE_ID,
} from './stateful-netris-db';

vi.mock('@repo/ipam', () => ({
  allocateIpInPrefix: vi.fn(),
}));

describe('NetrisDeviceService unassign checkpoints', () => {
  function makeService(opts?: { failCheckpointWrite?: boolean; completedSteps?: string[] }) {
    const txCommittedSteps: unknown[] = [];
    const txExecute = vi.fn().mockImplementation(async (sql: string, _deploymentId: string, step: string) => {
      if (opts?.failCheckpointWrite && sql.includes('array_append')) {
        throw new Error('checkpoint write failed');
      }
      if (sql.includes('array_append')) txCommittedSteps.push(step);
      return 1;
    });
    const tx = {
      $executeRawUnsafe: txExecute,
      $queryRawUnsafe: vi.fn().mockResolvedValue([{ count: 0 }]),
    };

    const db = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
      $executeRawUnsafe: vi.fn().mockResolvedValue(1),
      $queryRawUnsafe: vi.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('completed_steps')) {
          return [{ completedSteps: opts?.completedSteps ?? ['delete_nat_rule', 'delete_public_ip', 'delete_private_ip', 'unassign_from_vnet', 'remove_from_cluster', 'unassign_db_cluster'] }];
        }
        if (sql.includes('netris_nat_rule_id')) return [{ netrisNatRuleId: null }];
        return [];
      }),
      deployment: {
        findUnique: vi.fn().mockResolvedValue({ publicIpAddressId: null, privateIpAddressId: null }),
        update: vi.fn().mockResolvedValue(undefined),
      },
      tag: { findFirst: vi.fn().mockResolvedValue({ id: 'tag-1' }) },
      tagAssignment: { findMany: vi.fn().mockResolvedValue([{ objectId: 'iface-1' }]) },
      interface: {
        findFirst: vi.fn().mockResolvedValue({ id: 'iface-1', name: 'eth9' }),
        findMany: vi.fn().mockResolvedValue([{ id: 'iface-1' }]),
      },
      prefix: { findFirst: vi.fn().mockResolvedValue({ id: 'prefix-1', organizationId: 'org-1' }) },
      clusterDeployment: { findFirst: vi.fn().mockResolvedValue(null), deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      zone: { findUnique: vi.fn().mockResolvedValue({ infinibandPartitionManager: null }) },
    };

    const service = Reflect.construct(NetrisDeviceService, [db, {}, {}, {}]);
    return { service, db, txExecute, txCommittedSteps };
  }

  it('writes create_default_ip checkpoint inside the allocation transaction', async () => {
    vi.mocked(allocateIpInPrefix).mockResolvedValue({
      id: 'ip-1',
      address: '10.0.0.1',
      prefixId: 'prefix-1',
      status: 'ACTIVE',
      vrfId: null,
      interfaceId: 'iface-1',
      natInsideId: null,
      dateCreated: new Date(),
      dateUpdated: new Date(),
      dateDeleted: null,
      organizationId: 'org-1',
      description: null,
    });
    const { service, db, txExecute } = makeService();
    Reflect.set(service, 'resolveNetrisServerId', vi.fn().mockResolvedValue(42));
    Reflect.set(service, 'resetDeviceVnet', vi.fn().mockResolvedValue(undefined));
    Reflect.set(service, 'removeServerFromNetrisCluster', vi.fn().mockResolvedValue(undefined));

    await service.unassign('dep-1', 'device-1', 'org-1', 'zone-1');

    expect(allocateIpInPrefix).toHaveBeenCalledTimes(1);
    expect(
      db.$executeRawUnsafe.mock.calls.some(
        ([sql]: [string]) => typeof sql === 'string' && sql.includes('array_append(completed_steps'),
      ),
    ).toBe(false);
    expect(
      txExecute.mock.calls.some(
        ([sql, deploymentId, step]: [string, string, string]) =>
          typeof sql === 'string' &&
          sql.includes('array_append(completed_steps') &&
          deploymentId === 'dep-1' &&
          step === 'create_default_ip',
      ),
    ).toBe(true);
  });

  it('continues teardown without completing when the create_default_ip checkpoint write fails', async () => {
    vi.mocked(allocateIpInPrefix).mockResolvedValue({ id: 'ip-1', address: '10.0.0.1', vrfId: null });
    const { service, db, txCommittedSteps } = makeService({
      failCheckpointWrite: true,
      completedSteps: ['delete_nat_rule', 'delete_public_ip', 'delete_private_ip'],
    });
    Reflect.set(service, 'resolveNetrisServerId', vi.fn().mockResolvedValue(42));
    Reflect.set(service, 'resetDeviceVnet', vi.fn().mockResolvedValue(undefined));
    Reflect.set(service, 'removeServerFromNetrisCluster', vi.fn().mockResolvedValue(undefined));

    await expect(service.unassign('dep-1', 'device-1', 'org-1', 'zone-1')).resolves.toBeUndefined();

    expect(txCommittedSteps).toEqual([]);
    expect(
      db.$executeRawUnsafe.mock.calls.some(
        ([sql]: [string]) => typeof sql === 'string' && sql.includes("status = 'completed'"),
      ),
    ).toBe(false);
  });
});

describe('NetrisDeviceService assign idempotency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeService() {
    const db = {
      $transaction: vi.fn(),
      $executeRawUnsafe: vi.fn().mockResolvedValue(1),
      $queryRawUnsafe: vi.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('netris_nat_rule_id')) return [{ netrisNatRuleId: 77 }];
        return [];
      }),
      deployment: {
        findUnique: vi.fn().mockResolvedValue({ privateIpAddressId: 'ip-private-1', publicIpAddressId: 'ip-public-1' }),
        update: vi.fn().mockResolvedValue(undefined),
      },
      ipAddress: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findUnique: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => {
          if (where.id === 'ip-private-1') {
            return { id: 'ip-private-1', address: '10.0.0.2', deletedAt: null };
          }
          if (where.id === 'ip-public-1') {
            return { id: 'ip-public-1', address: '203.0.113.7', deletedAt: null };
          }
          return null;
        }),
      },
    };

    const service = Reflect.construct(NetrisDeviceService, [db, {}, { deleteNatRule: vi.fn() }, {}]);
    return { service, db };
  }

  it('reuses existing deployment IPs and NAT rule on retry', async () => {
    const { service, db } = makeService();
    const privateMethods = service as unknown as Record<string, unknown>;
    privateMethods.findNorthSouthInterface = vi.fn().mockResolvedValue({ id: 'iface-1', name: 'eth9' });
    privateMethods.findNorthSouthInterfaceIds = vi.fn().mockResolvedValue(['iface-1', 'iface-2']);
    privateMethods.findZoneNatPrefixes = vi.fn().mockResolvedValue([{ id: 'nat-prefix-1' }]);
    privateMethods.resolveNetrisServerId = vi.fn().mockResolvedValue(42);
    privateMethods.createDnatRule = vi.fn().mockResolvedValue(1234);
    privateMethods.assignDeviceToVnet = vi.fn().mockResolvedValue(undefined);
    privateMethods.resetDeviceVnet = vi.fn().mockResolvedValue(undefined);
    privateMethods.assignServerToNetrisCluster = vi.fn().mockResolvedValue(undefined);
    privateMethods.removeServerFromNetrisCluster = vi.fn().mockResolvedValue(undefined);

    await service.assign({
      deploymentId: 'dep-1',
      deviceId: 'device-1',
      organizationId: 'org-1',
      zoneId: 'zone-1',
      clusterId: 'cluster-1',
      vpc: { clusterId: 'cluster-1', netrisVnetId: 99, netrisTenantId: 1, netrisVpcId: 2, subnetPrefixId: 'subnet-1' },
    });

    expect(allocateIpInPrefix).not.toHaveBeenCalled();
    expect(privateMethods.createDnatRule).not.toHaveBeenCalled();
    expect(db.deployment.update).toHaveBeenCalledWith({
      where: { id: 'dep-1' },
      data: { privateIpAddressId: 'ip-private-1', publicIpAddressId: 'ip-public-1' },
    });
    expect(db.$executeRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO plugin_netris.deployment_netris'),
      'dep-1',
      77,
    );
  });

  it('fails closed on partial deployment assignment instead of allocating new IPs', async () => {
    const { service, db } = makeService();
    db.deployment.findUnique.mockResolvedValueOnce({ privateIpAddressId: 'ip-private-1', publicIpAddressId: null });
    const privateMethods = service as unknown as Record<string, unknown>;
    privateMethods.findNorthSouthInterface = vi.fn().mockResolvedValue({ id: 'iface-1', name: 'eth9' });
    privateMethods.findZoneNatPrefixes = vi.fn().mockResolvedValue([{ id: 'nat-prefix-1' }]);
    privateMethods.resolveNetrisServerId = vi.fn().mockResolvedValue(42);

    await expect(
      service.assign({
        deploymentId: 'dep-1',
        deviceId: 'device-1',
        organizationId: 'org-1',
        zoneId: 'zone-1',
        clusterId: 'cluster-1',
        vpc: {
          clusterId: 'cluster-1',
          netrisVnetId: 99,
          netrisTenantId: 1,
          netrisVpcId: 2,
          subnetPrefixId: 'subnet-1',
        },
      }),
    ).rejects.toThrow('partial network assignment');

    expect(allocateIpInPrefix).not.toHaveBeenCalled();
    expect(db.ipAddress.updateMany).not.toHaveBeenCalled();
  });

  it('fails assign before any address write when the zone has no nat prefix', async () => {
    const { service, db } = makeService();
    db.ipAddress.updateMany = vi.fn().mockResolvedValue({ count: 0 });
    Reflect.set(service, 'findNorthSouthInterface', vi.fn().mockResolvedValue({ id: 'iface-1', name: 'eth9' }));
    Reflect.set(service, 'findZoneNatPrefixes', vi.fn().mockResolvedValue([]));
    Reflect.set(service, 'resolveNetrisServerId', vi.fn().mockResolvedValue(42));

    await expect(
      service.assign({
        deploymentId: 'dep-1',
        deviceId: 'device-1',
        organizationId: 'org-1',
        zoneId: 'zone-1',
        clusterId: 'cluster-1',
        vpc: { clusterId: 'cluster-1', netrisVnetId: 99, netrisTenantId: 1, netrisVpcId: 2, subnetPrefixId: 'subnet-1' },
      }),
    ).rejects.toThrow("No 'nat'-role prefix in zone zone-1");

    expect(db.ipAddress.updateMany).not.toHaveBeenCalled();
    expect(allocateIpInPrefix).not.toHaveBeenCalled();
  });
});

describe('NetrisDeviceService VNET tag rewriting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeService() {
    const netris = {
      getHardwareById: vi.fn().mockResolvedValue({
        data: [{ id: 42, name: 'server-1', tags: ['iface.eth9=old-vnet', 'role=gpu'] }],
      }),
      getVnetById: vi.fn().mockResolvedValue({ data: { id: 99, name: 'target-vnet' } }),
      updateServer: vi.fn().mockResolvedValue(undefined),
    };
    const vpcService = {
      resolveNetrisSite: vi.fn().mockResolvedValue({ id: 1, name: 'zone-a' }),
    };
    const service = Reflect.construct(NetrisDeviceService, [{}, {}, netris, vpcService]);
    return { service, netris, vpcService };
  }

  it('rewrites iface.* VNET tags before updating hardware', async () => {
    const { service, netris } = makeService();

    await (
      service as unknown as { assignDeviceToVnet: (netrisServerId: number, vnetId: number) => Promise<void> }
    ).assignDeviceToVnet(42, 99);

    expect(netris.updateServer).toHaveBeenCalledWith(
      42,
      expect.objectContaining({ tags: ['iface.eth9=target-vnet', 'role=gpu'] }),
    );
  });

  it('fails closed when no supported iface.* VNET tags are present', async () => {
    const { service, netris } = makeService();
    netris.getHardwareById.mockResolvedValueOnce({
      data: [{ id: 42, name: 'server-1', tags: ['role=gpu', 'rack=7'] }],
    });

    await expect(
      (
        service as unknown as { assignDeviceToVnet: (netrisServerId: number, vnetId: number) => Promise<void> }
      ).assignDeviceToVnet(42, 99),
    ).rejects.toThrow('no supported interface VNET tags found');
    expect(netris.updateServer).not.toHaveBeenCalled();
  });

  it('fails reset when no supported iface.* VNET tags are present', async () => {
    const { service, netris, vpcService } = makeService();
    netris.getHardwareById.mockResolvedValueOnce({
      data: [{ id: 42, name: 'server-1', tags: ['role=gpu', 'rack=7'] }],
    });

    await expect(
      (
        service as unknown as { resetDeviceVnet: (netrisServerId: number, zoneId: string) => Promise<void> }
      ).resetDeviceVnet(42, 'zone-1'),
    ).rejects.toThrow('no supported interface VNET tags found');
    expect(vpcService.resolveNetrisSite).toHaveBeenCalledWith('zone-1');
    expect(netris.updateServer).not.toHaveBeenCalled();
  });
});

const TEMPLATE_TABLE = 'plugin_netris.zone_server_cluster_template';

function serverClusterStore(initial: Record<string, number> = {}, initialTemplates: Record<string, number> = {}) {
  const rows = new Map(Object.entries(initial));
  const templates = new Map(Object.entries(initialTemplates));
  return {
    rows,
    templates,
    $queryRawUnsafe: vi.fn(async (sql: string, ...values: unknown[]) => {
      if (sql.includes(TEMPLATE_TABLE)) {
        const id = templates.get(`${String(values[0])}:${String(values[1])}`);
        return id === undefined ? [] : [{ netrisId: id }];
      }
      if (!sql.includes('plugin_netris.server_cluster')) throw new Error(`unexpected query: ${sql}`);
      const id = rows.get(String(values[0]));
      return id === undefined ? [] : [{ netrisServerClusterId: id }];
    }),
    $executeRawUnsafe: vi.fn(async (sql: string, ...values: unknown[]) => {
      if (sql.includes(TEMPLATE_TABLE)) {
        const key = `${String(values[0])}:${String(values[1])}`;
        if (!templates.has(key)) templates.set(key, Number(values[2]));
        return 1;
      }
      if (!sql.includes('plugin_netris.server_cluster')) throw new Error(`unexpected statement: ${sql}`);
      rows.set(String(values[0]), Number(values[1]));
      return 1;
    }),
  };
}

describe('NetrisDeviceService infiniband partition manager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const ctx = {
    deploymentId: 'dep-1',
    deviceId: 'device-1',
    organizationId: 'org-1',
    zoneId: 'zone-1',
    clusterId: 'cluster-1',
    vpc: { clusterId: 'cluster-1', netrisVnetId: 99, netrisTenantId: 1, netrisVpcId: 2, subnetPrefixId: 'subnet-1' },
  };

  function makeAssignService(
    infinibandPartitionManager: string | null,
    zone: Record<string, unknown> | null = { eastWestNetworkType: 'INFINIBAND', uuidSuffix: 'abc12' },
    storedTemplates: Record<string, number> = {},
  ) {
    const netris = {
      getServerClusterTemplates: vi.fn(),
      getServerClusters: vi.fn(),
      getTenants: vi.fn(),
      getHardwareById: vi.fn(),
      updateServerCluster: vi.fn(),
      createServerCluster: vi.fn(),
    };
    const vpcService = { resolveNetrisSite: vi.fn().mockResolvedValue({ id: 1, name: 'site-1' }) };
    const tx = { $executeRawUnsafe: vi.fn().mockResolvedValue(1) };
    const store = serverClusterStore({}, storedTemplates);
    const db = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
      $queryRawUnsafe: store.$queryRawUnsafe,
      $executeRawUnsafe: store.$executeRawUnsafe,
      zone: {
        findUnique: vi.fn().mockResolvedValue(zone ? { ...zone, infinibandPartitionManager } : null),
      },
    };
    const service = Reflect.construct(NetrisDeviceService, [db, {}, netris, vpcService]);
    return { service, netris, vpcService, store };
  }

  function stubNetrisLookups(netris: ReturnType<typeof makeAssignService>['netris'], templateName: string) {
    netris.getServerClusterTemplates.mockResolvedValue({ data: [{ id: 7, name: templateName }] });
    netris.getServerClusters.mockResolvedValue({
      data: [{ id: 5, name: 'cluster-1', servers: [{ id: 42, name: 'gpu-1', shared: false }] }],
    });
    netris.getTenants.mockResolvedValue({ data: [{ id: 9, name: 'Admin' }] });
    netris.getHardwareById.mockResolvedValue({ data: [{ name: 'gpu-1' }] });
  }

  const assign = (service: unknown) =>
    Reflect.get(Object(service), 'assignServerToNetrisCluster').call(service, ctx, 42);

  it('finds the roce template by the zone uuidSuffix and stores its id', async () => {
    const { service, netris, store } = makeAssignService('NETRIS', {
      eastWestNetworkType: 'ROCE',
      uuidSuffix: 'abc12',
    });
    stubNetrisLookups(netris, 'roce-abc12');

    await expect(assign(service)).resolves.toBeUndefined();
    expect(store.templates.get('zone-1:roce')).toBe(7);
  });

  it('finds the template by its stored id whatever Netris names it, with no uuidSuffix', async () => {
    const { service, netris } = makeAssignService(
      'NETRIS',
      { eastWestNetworkType: 'INFINIBAND', uuidSuffix: null },
      { 'zone-1:infiniband': 7 },
    );
    stubNetrisLookups(netris, 'IB-legacy-template');
    netris.getServerClusters.mockResolvedValueOnce({ data: [] });

    await assign(service);

    expect(netris.createServerCluster).toHaveBeenCalledWith(
      expect.objectContaining({ srvClusterTemplate: { id: 7, name: 'IB-legacy-template' } }),
    );
  });

  it('throws on a stored template id Netris no longer lists, with no fall-through to the name', async () => {
    const { service, netris } = makeAssignService('NETRIS', undefined, { 'zone-1:infiniband': 8 });
    stubNetrisLookups(netris, 'infiniband-abc12');

    await expect(assign(service)).rejects.toThrow(
      `Netris server cluster template 8 mapped to zone ${ctx.zoneId} (infiniband) not found`,
    );
  });

  it('keeps a stored template id for another network type out of the lookup', async () => {
    const { service, netris, store } = makeAssignService('NETRIS', undefined, { 'zone-1:roce': 8 });
    stubNetrisLookups(netris, 'infiniband-abc12');

    await assign(service);

    expect(store.templates.get('zone-1:infiniband')).toBe(7);
  });

  it('throws a named error when an unmapped zone has no uuidSuffix', async () => {
    const { service, netris } = makeAssignService('NETRIS', { eastWestNetworkType: 'INFINIBAND', uuidSuffix: null });
    stubNetrisLookups(netris, 'infiniband-abc12');

    await expect(assign(service)).rejects.toThrow('has no uuidSuffix; cannot derive its Netris names');
  });

  it('names the zone when the template is missing', async () => {
    const { service, netris } = makeAssignService('NETRIS');
    stubNetrisLookups(netris, 'infiniband-other');

    await expect(assign(service)).rejects.toThrow(
      `No Netris server cluster template "infiniband-abc12" for zone ${ctx.zoneId} (infiniband)`,
    );
  });

  it('throws when the zone row is missing', async () => {
    const { service } = makeAssignService('NETRIS', null);

    await expect(assign(service)).rejects.toThrow(`Zone ${ctx.zoneId} not found`);
  });

  it('still finds a soft-deleted cluster for teardown, preferring a live one', async () => {
    const db = { clusterDeployment: { findFirst: vi.fn().mockResolvedValue({ clusterId: 'cluster-deleted' }) } };
    const service = Reflect.construct(NetrisDeviceService, [db, {}, {}, {}]);

    await expect(Reflect.get(service, 'clusterIdForDeploymentOrNull').call(service, 'dep-1')).resolves.toBe(
      'cluster-deleted',
    );
    expect(db.clusterDeployment.findFirst).toHaveBeenCalledWith({
      where: { deploymentId: 'dep-1' },
      orderBy: { cluster: { dateDeleted: { sort: 'asc', nulls: 'first' } } },
      select: { clusterId: true },
    });
  });

  it('resolves the site by zone id when it creates the server cluster', async () => {
    const { service, netris, vpcService } = makeAssignService('NETRIS');
    stubNetrisLookups(netris, 'infiniband-abc12');

    await assign(service);

    expect(vpcService.resolveNetrisSite).toHaveBeenCalledWith(ctx.zoneId);
  });

  it('does not touch netris server clusters in a Hydra OS-managed zone', async () => {
    const { service, netris, vpcService } = makeAssignService('BROKKR');

    await Reflect.get(service, 'assignServerToNetrisCluster').call(service, ctx, 42);

    expect(vpcService.resolveNetrisSite).not.toHaveBeenCalled();
    expect(netris.getServerClusters).not.toHaveBeenCalled();
    expect(netris.createServerCluster).not.toHaveBeenCalled();
  });

  it('keeps assigning netris server clusters when netris manages the partitions', async () => {
    const { service, netris } = makeAssignService('NETRIS');
    netris.getServerClusterTemplates.mockResolvedValue({ data: [{ id: 7, name: 'infiniband-abc12' }] });
    netris.getServerClusters.mockResolvedValue({
      data: [{ id: 5, name: 'cluster-1', servers: [{ id: 42, name: 'gpu-1', shared: false }] }],
    });
    netris.getTenants.mockResolvedValue({ data: [{ id: 9, name: 'Admin' }] });
    netris.getHardwareById.mockResolvedValue({ data: [{ name: 'gpu-1' }] });

    await Reflect.get(service, 'assignServerToNetrisCluster').call(service, ctx, 42);

    expect(netris.getServerClusters).toHaveBeenCalledTimes(1);
    expect(netris.createServerCluster).not.toHaveBeenCalled();
    expect(netris.updateServerCluster).not.toHaveBeenCalled();
  });

  it('skips netris cluster removal in a Hydra OS-managed zone but still checkpoints the step', async () => {
    const checkpointed: string[] = [];
    const db = {
      $transaction: vi.fn(),
      $executeRawUnsafe: vi.fn().mockImplementation(async (sql: string, ...values: unknown[]) => {
        if (sql.includes('array_append')) checkpointed.push(String(values[1]));
        return 1;
      }),
      $queryRawUnsafe: vi.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('completed_steps')) {
          return [
            {
              completedSteps: [
                'delete_nat_rule',
                'delete_public_ip',
                'delete_private_ip',
                'create_default_ip',
                'unassign_from_vnet',
              ],
            },
          ];
        }
        if (sql.includes('netris_nat_rule_id')) return [{ netrisNatRuleId: null }];
        return [];
      }),
      deployment: {
        findUnique: vi.fn().mockResolvedValue({ publicIpAddressId: null, privateIpAddressId: null }),
        update: vi.fn().mockResolvedValue(undefined),
      },
      clusterDeployment: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      zone: { findUnique: vi.fn().mockResolvedValue({ infinibandPartitionManager: 'BROKKR' }) },
    };
    const service = Reflect.construct(NetrisDeviceService, [db, {}, {}, {}]);
    const removeServerFromNetrisCluster = vi.fn();
    const resolveNetrisServerId = vi.fn();
    Reflect.set(service, 'removeServerFromNetrisCluster', removeServerFromNetrisCluster);
    Reflect.set(service, 'resolveNetrisServerId', resolveNetrisServerId);

    await service.unassign('dep-1', 'device-1', 'org-1', 'zone-1');

    expect(removeServerFromNetrisCluster).not.toHaveBeenCalled();
    expect(resolveNetrisServerId).not.toHaveBeenCalled();
    expect(checkpointed).toContain('remove_from_cluster');
    expect(checkpointed).toContain('unassign_db_cluster');
  });
});

describe('NetrisDeviceService north-south inventory lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function setup() {
    const fake = createStatefulNetrisDb();
    vi.mocked(allocateIpInPrefix).mockImplementation(async (_tx, params) => fake.allocate(params));
    const service = Reflect.construct(NetrisDeviceService, [fake.db, {}, { deleteNatRule: vi.fn() }, {}]);
    const stubs = stubNetrisSide(service);
    const logger = Reflect.get(service, 'logger');
    const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    return { fake, service, stubs, errorLog };
  }

  function seedInventoryPlaceholder(fake: ReturnType<typeof createStatefulNetrisDb>) {
    return fake.addIp({
      id: 'ip-inventory',
      address: '10.5.0.200/24',
      prefixId: DEFAULT_PREFIX_ID,
      organizationId: DEFAULT_PREFIX_ORG,
      interfaceId: 'iface-ns-1',
    });
  }

  function assignContext(deploymentId: string) {
    return {
      deploymentId,
      deviceId: DEVICE_ID,
      organizationId: 'org-customer',
      zoneId: ZONE_ID,
      clusterId: 'cluster-1',
      vpc: VPC_ROW,
    };
  }

  function placeholderAllocations() {
    return vi.mocked(allocateIpInPrefix).mock.calls.filter(([, params]) => params.prefixId === DEFAULT_PREFIX_ID);
  }

  it('finds every live north-south interface of the device and nothing else', async () => {
    const { fake, service } = setup();
    fake.interfaces.push({ id: 'iface-ns-deleted', deviceId: DEVICE_ID, northSouth: true, deletedAt: new Date() });

    await expect(Reflect.get(service, 'findNorthSouthInterfaceIds').call(service, DEVICE_ID)).resolves.toEqual([
      'iface-ns-1',
      'iface-ns-2',
    ]);
  });

  it('leaves only the deployment private IP on north-south interfaces after assign', async () => {
    const { fake, service } = setup();
    const inventory = seedInventoryPlaceholder(fake);
    const inBand = fake.addIp({
      id: 'ip-inband',
      address: '10.9.0.5/24',
      prefixId: 'prefix-inband',
      organizationId: DEFAULT_PREFIX_ORG,
      interfaceId: 'iface-inband',
    });
    fake.addDeployment('dep-1');

    await service.assign(assignContext('dep-1'));

    const privateIpId = fake.deployments.get('dep-1')?.privateIpAddressId;
    expect(privateIpId).toBeTruthy();
    expect(fake.activeNsIps().map((ip) => ip.id)).toEqual([privateIpId]);
    expect(inventory.deletedAt).toBeInstanceOf(Date);
    expect(inBand.deletedAt).toBeNull();
    expect(fake.ips.get(fake.deployments.get('dep-1')?.publicIpAddressId ?? '')?.deletedAt).toBeNull();
  });

  it('keeps exactly one placeholder per device across repeated assign and unassign cycles', async () => {
    const { fake, service } = setup();
    seedInventoryPlaceholder(fake);

    for (const deploymentId of ['dep-1', 'dep-2', 'dep-3']) {
      fake.addDeployment(deploymentId);
      await service.assign(assignContext(deploymentId));
      const privateIpId = fake.deployments.get(deploymentId)?.privateIpAddressId;
      expect(fake.activeNsIps().map((ip) => ip.id)).toEqual([privateIpId]);
      expect(fake.activeNsPlaceholders()).toHaveLength(0);

      await service.unassign(deploymentId, DEVICE_ID, 'org-customer', ZONE_ID, 'cluster-1');
      fake.deployments.set(deploymentId, { privateIpAddressId: null, publicIpAddressId: null, endDate: new Date() });
      expect(fake.activeNsIps()).toHaveLength(1);
      expect(fake.activeNsPlaceholders()).toHaveLength(1);
    }

    fake.addDeployment('dep-4');
    await service.assign(assignContext('dep-4'));
    expect(fake.activeNsIps().map((ip) => ip.id)).toEqual([fake.deployments.get('dep-4')?.privateIpAddressId]);
    expect([...fake.ips.values()].filter((ip) => ip.prefixId === DEFAULT_PREFIX_ID && !ip.deletedAt)).toHaveLength(0);
  });

  it('does not allocate a placeholder when one is already on a north-south interface', async () => {
    const { fake, service } = setup();
    seedInventoryPlaceholder(fake);
    fake.addDeployment('dep-1');

    await service.unassign('dep-1', DEVICE_ID, 'org-customer', ZONE_ID, 'cluster-1');

    expect(placeholderAllocations()).toHaveLength(0);
    expect(fake.checkpoints.get('dep-1')?.steps).toContain('create_default_ip');
    expect(fake.checkpoints.get('dep-1')?.status).toBe('completed');
  });

  it('allocates a placeholder when only a leftover VPC address remains on north-south', async () => {
    const { fake, service } = setup();
    fake.addIp({
      id: 'ip-leftover-vpc',
      address: '172.16.0.9/24',
      prefixId: 'prefix-vpc',
      organizationId: 'org-customer',
      interfaceId: 'iface-ns-1',
    });
    fake.addDeployment('dep-1');

    await service.unassign('dep-1', DEVICE_ID, 'org-customer', ZONE_ID, 'cluster-1');

    expect(placeholderAllocations()).toHaveLength(1);
    expect(fake.activeNsPlaceholders()).toHaveLength(1);
  });

  it('allocates exactly one placeholder when the north-south interfaces are empty', async () => {
    const { fake, service } = setup();
    fake.addDeployment('dep-1');

    await service.unassign('dep-1', DEVICE_ID, 'org-customer', ZONE_ID, 'cluster-1');

    expect(placeholderAllocations()).toHaveLength(1);
    expect(fake.activeNsPlaceholders()).toHaveLength(1);
  });

  it('owns the placeholder by the default-host-primary prefix org, not the departing customer', async () => {
    const { fake, service } = setup();
    fake.addDeployment('dep-1');

    await service.unassign('dep-1', DEVICE_ID, 'org-customer', ZONE_ID, 'cluster-1');

    expect(placeholderAllocations()[0]?.[1].organizationId).toBe(DEFAULT_PREFIX_ORG);
    expect(fake.activeNsPlaceholders()[0]?.organizationId).toBe(DEFAULT_PREFIX_ORG);
  });

  it('allocates the placeholder from the zone prefix tagged default-host-primary', async () => {
    const { fake, service } = setup();
    fake.addDeployment('dep-1');

    await service.unassign('dep-1', DEVICE_ID, 'org-customer', ZONE_ID, 'cluster-1');

    expect(vi.mocked(allocateIpInPrefix).mock.calls.map(([, params]) => params.prefixId)).toEqual([DEFAULT_PREFIX_ID]);
  });

  it.each([
    ['no zone prefix carries the tag', (fake: ReturnType<typeof setup>['fake']) => fake.prefixes[0].tags?.splice(0)],
    ['the default-host-primary tag does not exist', (fake: ReturnType<typeof setup>['fake']) => fake.globalTags.delete('default-host-primary')],
  ])('fails with a 409 and picks no primary-role prefix when %s', async (_name, removeTag) => {
    const { fake, service } = setup();
    removeTag(fake);
    fake.addDeployment('dep-1');

    const error = await service
      .unassign('dep-1', DEVICE_ID, 'org-customer', ZONE_ID, 'cluster-1')
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DefaultHostConfigMissingException);
    expect(error).toMatchObject({
      status: 409,
      message: 'Zone zone-1 has no prefix tagged default-host-primary; add one and retry End Rental.',
    });
    expect(placeholderAllocations()).toHaveLength(0);
  });

  it('on resume runs only the missing placeholder step and then completes', async () => {
    const { fake, service, stubs } = setup();
    fake.addDeployment('dep-1');
    fake.checkpoints.set('dep-1', {
      steps: [
        'delete_nat_rule',
        'delete_public_ip',
        'delete_private_ip',
        'unassign_from_vnet',
        'remove_from_cluster',
        'unassign_db_cluster',
      ],
      status: 'in_progress',
    });

    await service.unassign('dep-1', DEVICE_ID, 'org-customer', ZONE_ID);

    expect(stubs.resetDeviceVnet).not.toHaveBeenCalled();
    expect(stubs.removeServerFromNetrisCluster).not.toHaveBeenCalled();
    expect(fake.db.deployment.update).not.toHaveBeenCalled();
    expect(fake.db.clusterDeployment.deleteMany).not.toHaveBeenCalled();
    expect(placeholderAllocations()).toHaveLength(1);
    expect(fake.db.$transaction).toHaveBeenCalledTimes(1);
    expect(fake.checkpointWrites).toEqual([{ deploymentId: 'dep-1', step: 'create_default_ip' }]);
    expect(fake.checkpoints.get('dep-1')?.status).toBe('completed');
  });

  it('on retry skips create_default_ip already checkpointed and never allocates a second placeholder', async () => {
    const { fake, service } = setup();
    seedInventoryPlaceholder(fake);
    fake.addDeployment('dep-1');
    // Interrupted after the private IP was freed AND create_default_ip already completed.
    fake.checkpoints.set('dep-1', {
      steps: ['delete_nat_rule', 'delete_public_ip', 'delete_private_ip', 'create_default_ip'],
      status: 'in_progress',
    });
    const allocationsBefore = [...fake.ips.values()].length;

    await service.unassign('dep-1', DEVICE_ID, 'org-customer', ZONE_ID, 'cluster-1');

    expect(placeholderAllocations()).toHaveLength(0);
    expect([...fake.ips.values()].length).toBe(allocationsBefore);
    expect(fake.activeNsPlaceholders().map((ip) => ip.id)).toEqual(['ip-inventory']);
    expect(fake.db.$transaction).not.toHaveBeenCalled();
    expect(fake.checkpoints.get('dep-1')?.status).toBe('completed');
  });

  it('on resume of an unassign interrupted after delete_private_ip reuses the live placeholder', async () => {
    const { fake, service } = setup();
    const placeholder = seedInventoryPlaceholder(fake);
    fake.addDeployment('dep-1');
    // Interrupted after the private IP was freed, before create_default_ip ran.
    fake.checkpoints.set('dep-1', {
      steps: ['delete_nat_rule', 'delete_public_ip', 'delete_private_ip'],
      status: 'in_progress',
    });

    await service.unassign('dep-1', DEVICE_ID, 'org-customer', ZONE_ID, 'cluster-1');

    // The pre-existing placeholder is still the one live default-host row: reused, not re-allocated.
    expect(placeholder.deletedAt).toBeNull();
    expect(placeholderAllocations()).toHaveLength(0);
    expect(fake.activeNsPlaceholders()).toHaveLength(1);
    expect(fake.checkpoints.get('dep-1')?.status).toBe('completed');
  });
});

describe('NetrisDeviceService nat prefix fallthrough', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function setup() {
    const fake = createStatefulNetrisDb();
    vi.mocked(allocateIpInPrefix).mockImplementation(async (_tx, params) => fake.allocate(params));
    const service = Reflect.construct(NetrisDeviceService, [fake.db, {}, { deleteNatRule: vi.fn() }, {}]);
    stubNetrisSide(service);
    return { fake, service };
  }

  function assignContext(deploymentId: string) {
    return {
      deploymentId,
      deviceId: DEVICE_ID,
      organizationId: 'org-customer',
      zoneId: ZONE_ID,
      clusterId: 'cluster-1',
      vpc: VPC_ROW,
    };
  }

  it('walks nat prefixes in order and falls through to the next when one is exhausted', async () => {
    const { fake, service } = setup();
    fake.prefixes.length = 0;
    fake.prefixes.push(
      { id: DEFAULT_PREFIX_ID, zoneId: ZONE_ID, roleSlug: 'primary', organizationId: DEFAULT_PREFIX_ORG, base: '10.5.0', tags: ['default-host-primary'] },
      { id: VPC_PREFIX_ID, zoneId: ZONE_ID, roleSlug: 'vpc-subnet', organizationId: 'org-customer', base: '172.16.0' },
      { id: 'prefix-nat-1', zoneId: ZONE_ID, roleSlug: 'nat', organizationId: 'org-supplier', base: '198.51.100' },
      { id: 'prefix-nat-2', zoneId: ZONE_ID, roleSlug: 'nat', organizationId: 'org-supplier', base: '198.51.101' },
    );
    fake.addDeployment('dep-1');
    vi.mocked(allocateIpInPrefix).mockImplementation(async (_tx, params) => {
      if (params.prefixId === 'prefix-nat-1') {
        throw new Error(`Prefix ${params.prefixId} (198.51.100.0/24) has no available addresses`);
      }
      return fake.allocate(params);
    });

    await service.assign(assignContext('dep-1'));

    const publicIpId = fake.deployments.get('dep-1')?.publicIpAddressId;
    expect(fake.ips.get(publicIpId ?? '')?.prefixId).toBe('prefix-nat-2');
    expect(
      vi.mocked(allocateIpInPrefix).mock.calls.filter(([, params]) => params.prefixId === 'prefix-nat-1'),
    ).toHaveLength(1);
    // Assign completes and the deployment's NAT inside still points at the private IP even though the first prefix was exhausted.
    expect(fake.ips.get(publicIpId ?? '')?.natInsideId).toBe(fake.deployments.get('dep-1')?.privateIpAddressId);
  });

  it('fails with the zone-naming error when every nat prefix is exhausted', async () => {
    const { fake, service } = setup();
    fake.prefixes.length = 0;
    fake.prefixes.push(
      { id: DEFAULT_PREFIX_ID, zoneId: ZONE_ID, roleSlug: 'primary', organizationId: DEFAULT_PREFIX_ORG, base: '10.5.0', tags: ['default-host-primary'] },
      { id: VPC_PREFIX_ID, zoneId: ZONE_ID, roleSlug: 'vpc-subnet', organizationId: 'org-customer', base: '172.16.0' },
      { id: 'prefix-nat-1', zoneId: ZONE_ID, roleSlug: 'nat', organizationId: 'org-supplier', base: '198.51.100' },
      { id: 'prefix-nat-2', zoneId: ZONE_ID, roleSlug: 'nat', organizationId: 'org-supplier', base: '198.51.101' },
    );
    fake.addDeployment('dep-1');
    vi.mocked(allocateIpInPrefix).mockImplementation(async (_tx, params) => {
      if (params.prefixId.startsWith('prefix-nat')) {
        throw new Error(`Prefix ${params.prefixId} has no available addresses`);
      }
      return fake.allocate(params);
    });

    await expect(service.assign(assignContext('dep-1'))).rejects.toThrow(
      'No available IP addresses in any NAT prefix for zone zone-1',
    );

    // The private IP was compensated back and no Netris rule exists.
    expect(fake.deployments.get('dep-1')?.privateIpAddressId).toBeNull();
    expect(fake.checkpoints.get('dep-1')?.steps ?? []).not.toContain('save_network_config');
  });

  it('restores soft-deleted north-south inventory addresses when the assign fails', async () => {
    const { fake, service } = setup();
    const inventory = fake.addIp({
      id: 'ip-inventory',
      address: '10.5.0.200/24',
      prefixId: DEFAULT_PREFIX_ID,
      organizationId: DEFAULT_PREFIX_ORG,
      interfaceId: 'iface-ns-1',
    });
    fake.addDeployment('dep-1');
    vi.mocked(allocateIpInPrefix).mockImplementation(async (_tx, params) => {
      if (params.prefixId.startsWith('prefix-nat')) {
        throw new Error(`Prefix ${params.prefixId} has no available addresses`);
      }
      return fake.allocate(params);
    });

    await expect(service.assign(assignContext('dep-1'))).rejects.toThrow(
      'No available IP addresses in any NAT prefix for zone zone-1',
    );

    // No address on the north-south interfaces stayed deleted.
    expect(inventory.deletedAt).toBeNull();
    expect(inventory.natInsideId).toBeNull();
    expect(fake.activeNsIps().map((ip) => ip.id)).toEqual(['ip-inventory']);
  });

  it('passes consumeAcrossVrfs for the nat allocation only', async () => {
    const { fake, service } = setup();
    fake.addDeployment('dep-1');

    await service.assign(assignContext('dep-1'));

    const natCall = vi.mocked(allocateIpInPrefix).mock.calls.find(
      ([, params]) => params.prefixId === NAT_PREFIX_ID,
    );
    const privateCall = vi.mocked(allocateIpInPrefix).mock.calls.find(
      ([, params]) => params.prefixId === VPC_PREFIX_ID,
    );
    expect(natCall?.[1].consumeAcrossVrfs).toBe(true);
    expect(privateCall?.[1].consumeAcrossVrfs).toBeUndefined();
  });

  it('rethrows allocator errors that are not exhaustion', async () => {
    const { fake, service } = setup();
    fake.addDeployment('dep-1');
    vi.mocked(allocateIpInPrefix).mockImplementation(async (_tx, params) => {
      if (params.prefixId === NAT_PREFIX_ID) throw new Error('connection refused');
      return fake.allocate(params);
    });

    await expect(service.assign(assignContext('dep-1'))).rejects.toThrow('connection refused');
  });
});

describe('NetrisDeviceService Netris cluster membership writes', () => {
  interface NetrisServer {
    id: number;
    name: string;
    shared: boolean;
  }
  interface NetrisClusterRow {
    id: number;
    name: string;
    servers: NetrisServer[];
  }

  const ctx = {
    deploymentId: 'dep-1',
    deviceId: 'device-1',
    organizationId: 'org-1',
    zoneId: 'zone-1',
    clusterId: 'cluster-1',
    vpc: { clusterId: 'cluster-1', netrisVnetId: 99, netrisTenantId: 1, netrisVpcId: 2, subnetPrefixId: 'subnet-1' },
  };
  const server = (id: number): NetrisServer => ({ id, name: `gpu-${id}`, shared: false });
  const copyRows = (rows: NetrisClusterRow[]) => rows.map((row) => ({ ...row, servers: [...row.servers] }));

  function deferred() {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  async function settle<T>(work: Promise<T>): Promise<T> {
    let done = false;
    const tracked = work.finally(() => {
      done = true;
    });
    tracked.catch(() => undefined);
    for (let i = 0; i < 120 && !done; i += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    return tracked;
  }

  function makeClusterService(
    initial: NetrisClusterRow[],
    options: { firstWriteGate?: Promise<void>; storedIds?: Record<string, number> } = {},
  ) {
    const empty: NetrisClusterRow[] = [];
    const state = { committed: copyRows(initial), beforeLastWrite: empty, staleReadsLeft: 0, staleReadsPerWrite: 0 };
    let gate = options.firstWriteGate;
    const write = async (mutate: () => void) => {
      const waitFor = gate;
      gate = undefined;
      if (waitFor) await waitFor;
      state.beforeLastWrite = copyRows(state.committed);
      mutate();
      state.staleReadsLeft = state.staleReadsPerWrite;
    };
    const netris = {
      getServerClusters: vi.fn(async () => {
        if (state.staleReadsLeft > 0) {
          state.staleReadsLeft -= 1;
          return { data: copyRows(state.beforeLastWrite) };
        }
        return { data: copyRows(state.committed) };
      }),
      updateServerCluster: vi.fn((id: number, body: { servers: NetrisServer[] }) =>
        write(() => {
          const row = state.committed.find((entry) => entry.id === id);
          if (row) row.servers = [...body.servers];
        }),
      ),
      createServerCluster: vi.fn((body: { name: string; servers: NetrisServer[] }) =>
        write(() => {
          state.committed.push({ id: 100 + state.committed.length, name: body.name, servers: [...body.servers] });
        }),
      ),
      getServerClusterTemplates: vi.fn().mockResolvedValue({ data: [{ id: 7, name: 'infiniband-abc12' }] }),
      getTenants: vi.fn().mockResolvedValue({ data: [{ id: 9, name: 'Admin' }] }),
      getHardwareById: vi.fn(async (id: number) => ({ data: [{ name: `gpu-${id}` }] })),
    };
    const tx = { $executeRawUnsafe: vi.fn().mockResolvedValue(1) };
    const store = serverClusterStore(options.storedIds, { 'zone-1:infiniband': 7 });
    const db = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
      $queryRawUnsafe: store.$queryRawUnsafe,
      $executeRawUnsafe: store.$executeRawUnsafe,
      zone: {
        findUnique: vi.fn().mockResolvedValue({
          eastWestNetworkType: 'INFINIBAND',
          uuidSuffix: 'abc12',
          infinibandPartitionManager: 'NETRIS',
        }),
      },
    };
    const vpcService = { resolveNetrisSite: vi.fn().mockResolvedValue({ id: 1, name: 'site-1' }) };
    const service = Reflect.construct(NetrisDeviceService, [db, {}, netris, vpcService]);
    const assign = (serverId: number): Promise<void> =>
      Reflect.get(service, 'assignServerToNetrisCluster').call(service, ctx, serverId);
    const remove = (serverId: number): Promise<void> =>
      Reflect.get(service, 'removeServerFromNetrisCluster').call(service, 'cluster-1', serverId);
    const memberIds = () => state.committed.map((row) => row.servers.map((member) => member.id));
    return { state, netris, db, tx, store, assign, remove, memberIds };
  }

  describe('the Netris server cluster id', () => {
    it('finds a cluster by its stored id whatever Netris names it', async () => {
      const harness = makeClusterService([{ id: 61, name: 'CL-ORG-eeba8-ZONE-1f66b', servers: [server(1)] }], {
        storedIds: { 'cluster-1': 61 },
      });

      await harness.assign(2);

      expect(harness.netris.createServerCluster).not.toHaveBeenCalled();
      expect(harness.netris.updateServerCluster).toHaveBeenCalledWith(61, expect.anything());
      expect(harness.memberIds()).toEqual([[1, 2]]);
      expect(harness.store.$executeRawUnsafe).not.toHaveBeenCalled();
    });

    it('removes a server from a cluster found by its stored id', async () => {
      const harness = makeClusterService([{ id: 61, name: 'Cluster-sjc1', servers: [1, 2].map(server) }], {
        storedIds: { 'cluster-1': 61 },
      });

      await harness.remove(2);

      expect(harness.memberIds()).toEqual([[1]]);
    });

    it('prefers the stored id over another cluster named by the cluster id', async () => {
      const harness = makeClusterService(
        [
          { id: 5, name: 'cluster-1', servers: [] },
          { id: 61, name: 'CL-renamed', servers: [server(1)] },
        ],
        { storedIds: { 'cluster-1': 61 } },
      );

      await harness.assign(2);

      expect(harness.netris.updateServerCluster).toHaveBeenCalledWith(61, expect.anything());
    });

    it('stores the id of a cluster it finds by the cluster id as name', async () => {
      const harness = makeClusterService([{ id: 5, name: 'cluster-1', servers: [server(1)] }]);

      await harness.assign(2);

      expect(harness.store.rows.get('cluster-1')).toBe(5);
    });

    it('falls back to the name when the stored id is gone and replaces it', async () => {
      const harness = makeClusterService([{ id: 5, name: 'cluster-1', servers: [server(1)] }], {
        storedIds: { 'cluster-1': 61 },
      });

      await harness.assign(2);

      expect(harness.netris.createServerCluster).not.toHaveBeenCalled();
      expect(harness.store.rows.get('cluster-1')).toBe(5);
    });

    it('stores the id Netris gives a cluster it creates', async () => {
      const harness = makeClusterService([]);

      await harness.assign(2);

      expect(harness.netris.createServerCluster).toHaveBeenCalledTimes(1);
      expect(harness.store.rows.get('cluster-1')).toBe(100);
    });
  });

  it('holds the cluster advisory lock around each write', async () => {
    const { assign, db, tx } = makeClusterService([{ id: 5, name: 'cluster-1', servers: [server(1)] }]);

    await assign(2);

    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 120_000 });
    expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      'netris-cluster:cluster-1',
    );
  });

  it('sends the removes queued behind an in-flight write in one write', async () => {
    const gate = deferred();
    const harness = makeClusterService([{ id: 5, name: 'cluster-1', servers: [1, 2, 3, 4, 5].map(server) }], {
      firstWriteGate: gate.promise,
    });

    const first = harness.remove(2);
    await vi.waitFor(() => expect(harness.netris.updateServerCluster).toHaveBeenCalledTimes(1));
    const queued = [3, 4, 5].map((id) => harness.remove(id));
    gate.resolve();
    await Promise.all([first, ...queued]);

    expect(harness.netris.updateServerCluster).toHaveBeenCalledTimes(2);
    expect(harness.memberIds()).toEqual([[1]]);
  });

  it('fails only the queued add whose Netris hardware is missing', async () => {
    const gate = deferred();
    const harness = makeClusterService([{ id: 5, name: 'cluster-1', servers: [server(1)] }], {
      firstWriteGate: gate.promise,
    });
    harness.netris.getHardwareById.mockImplementation(async (id: number) => ({
      data: id === 4 ? [] : [{ name: `gpu-${id}` }],
    }));

    const first = harness.assign(2);
    await vi.waitFor(() => expect(harness.netris.updateServerCluster).toHaveBeenCalledTimes(1));
    const queued = Promise.allSettled([3, 4].map((id) => harness.assign(id)));
    gate.resolve();
    await first;

    const [three, four] = await queued;
    expect(three?.status).toBe('fulfilled');
    expect(four).toEqual({
      status: 'rejected',
      reason: expect.objectContaining({ message: 'Netris server 4 not found' }),
    });
    expect(harness.memberIds()).toEqual([[1, 2, 3]]);
  });

  describe('when a Netris read returns the member list from before the last write', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('does not put back the server the previous remove took out', async () => {
      const harness = makeClusterService([{ id: 5, name: 'cluster-1', servers: [1, 2, 3].map(server) }]);
      harness.state.staleReadsPerWrite = 1;

      await settle(Promise.all([harness.remove(2), harness.remove(3)]));

      expect(harness.memberIds()).toEqual([[1]]);
    });

    it('does not drop the server the previous assign added', async () => {
      const harness = makeClusterService([{ id: 5, name: 'cluster-1', servers: [server(1)] }]);
      harness.state.staleReadsPerWrite = 1;

      await settle(Promise.all([harness.assign(2), harness.assign(3)]));

      expect(harness.memberIds()).toEqual([[1, 2, 3]]);
    });

    it('does not create a second cluster when the new one is not listed yet', async () => {
      const harness = makeClusterService([]);
      harness.state.staleReadsPerWrite = 1;

      await settle(Promise.all([harness.assign(2), harness.assign(3)]));

      expect(harness.netris.createServerCluster).toHaveBeenCalledTimes(1);
      expect(harness.memberIds()).toEqual([[2, 3]]);
    });

    it('rejects the remove when Netris keeps listing the server', async () => {
      const harness = makeClusterService([{ id: 5, name: 'cluster-1', servers: [1, 2].map(server) }]);
      harness.state.staleReadsPerWrite = Number.POSITIVE_INFINITY;

      await expect(settle(harness.remove(2))).rejects.toThrow(
        'Netris cluster "cluster-1" still lists server 2 30s after the update',
      );
    });

    it('rejects the assign and stores no id when Netris never lists the cluster it created', async () => {
      const harness = makeClusterService([]);
      harness.state.staleReadsPerWrite = Number.POSITIVE_INFINITY;

      await expect(settle(harness.assign(2))).rejects.toThrow(
        'Netris cluster "cluster-1" still lacks server 2 30s after the update',
      );
      expect(harness.netris.createServerCluster).toHaveBeenCalledTimes(1);
      expect(harness.store.$executeRawUnsafe).not.toHaveBeenCalled();
    });
  });
});
