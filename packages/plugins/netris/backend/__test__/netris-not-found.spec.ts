// Proves Netris attach preconditions (no north-south interface, stale Netris VPC) surface as 404s, while config faults don't.
// Services are built over vi.fn() fakes via Reflect.construct.
import { HttpException, NotFoundException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { NetrisClusterProvider } from '../netris-cluster.provider';
import { NetrisDeviceService } from '../netris-device.service';

const vpc = {
  netrisTenantId: 1,
  netrisVpcId: 2,
  netrisVnetId: 99,
  vrfId: 'vrf-1',
  subnetPrefixId: 'subnet-1',
  gatewayId: 'gw-1',
};
const ctx = {
  deploymentId: 'dep-1',
  deviceId: 'device-1',
  organizationId: 'org-1',
  zoneId: 'zone-1',
  clusterId: 'cluster-1',
  vpc,
};

function makeClusterAssignService(tenantName: string) {
  const netris = {
    getServerClusterTemplates: vi.fn().mockResolvedValue({ data: [{ id: 7, name: 'infiniband-zzzzz' }] }),
    getServerClusters: vi.fn().mockResolvedValue({ data: [] }),
    getTenants: vi.fn().mockResolvedValue({ data: [{ id: 9, name: tenantName }] }),
    getHardwareById: vi.fn().mockResolvedValue({ data: [{ name: 'gpu-1' }] }),
    createServerCluster: vi.fn(),
    updateServerCluster: vi.fn(),
  };
  const vpcService = { resolveNetrisSite: vi.fn().mockResolvedValue({ id: 1, name: 'site-1' }) };
  // assignServerToNetrisCluster batches through the cluster lock, which wraps the write in db.$transaction;
  // the callback just needs a tx with $executeRawUnsafe for the advisory lock (see netris-device.service.spec.ts).
  const tx = { $executeRawUnsafe: vi.fn().mockResolvedValue(1) };
  const db = {
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    $queryRawUnsafe: vi.fn().mockResolvedValue([]),
    $executeRawUnsafe: vi.fn().mockResolvedValue(1),
    zone: {
      findUnique: vi
        .fn()
        .mockResolvedValue({
          eastWestNetworkType: 'INFINIBAND',
          infinibandPartitionManager: 'NETRIS',
          uuidSuffix: 'zzzzz',
        }),
    },
  };
  const service = Reflect.construct(NetrisDeviceService, [db, {}, netris, vpcService]);
  return { service, netris };
}

describe('NetrisDeviceService precondition failures', () => {
  beforeEach(() => vi.clearAllMocks());

  it('404s a device with no north-south interface, before touching the deployment', async () => {
    const db = {
      tag: { findFirst: vi.fn().mockResolvedValue(null) },
      deployment: { findUnique: vi.fn() },
      prefix: { findFirst: vi.fn(), findMany: vi.fn() },
    };
    const service = Reflect.construct(NetrisDeviceService, [db, {}, {}, {}]);

    const error = await service.assign(ctx).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect(error).toHaveProperty('message', 'No north-south interface for device device-1');
    expect(db.deployment.findUnique).not.toHaveBeenCalled();
    expect(db.prefix.findFirst).not.toHaveBeenCalled();
    expect(db.prefix.findMany).not.toHaveBeenCalled();
  });

  it('404s a DNAT rule for a Netris VPC that no longer exists', async () => {
    const netris = {
      getVpcs: vi.fn().mockResolvedValue({ data: [{ id: 7, name: 'other' }] }),
      createNatRule: vi.fn(),
    };
    const vpcService = { resolveNetrisSite: vi.fn().mockResolvedValue({ id: 1, name: 'site-1' }) };
    const service = Reflect.construct(NetrisDeviceService, [{}, {}, netris, vpcService]);

    const error = await Reflect.get(service, 'createDnatRule')
      .call(service, ctx, '203.0.113.7/24', '10.0.0.2/24')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect(error).toHaveProperty('message', 'Netris VPC 2 not found');
    expect(netris.createNatRule).not.toHaveBeenCalled();
  });

  it('keeps a missing Netris Admin tenant a server fault', async () => {
    const { service } = makeClusterAssignService('tenant-9');

    const error = await Reflect.get(service, 'assignServerToNetrisCluster')
      .call(service, ctx, 42)
      .catch((e: unknown) => e);

    expect(error).toHaveProperty('message', 'Netris "Admin" tenant not found');
    expect(error).not.toBeInstanceOf(HttpException);
  });

  it("creates the server cluster under the Netris 'Admin' tenant in a new VPC", async () => {
    const { service, netris } = makeClusterAssignService('Admin');
    netris.getServerClusters
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValue({ data: [{ id: 5, name: 'cluster-1', servers: [{ id: 42 }] }] });

    await Reflect.get(service, 'assignServerToNetrisCluster').call(service, ctx, 42);

    expect(netris.createServerCluster).toHaveBeenCalledWith(
      expect.objectContaining({ admin: { id: 9, name: 'Admin' }, vpc: { id: 0, name: 'Create New' } }),
    );
  });
});

describe('NetrisClusterProvider attach', () => {
  beforeEach(() => vi.clearAllMocks());

  it('surfaces the 404 even when the rollback unassign fails', async () => {
    const db = {
      deployment: { findUnique: vi.fn().mockResolvedValue({ privateIpAddressId: null, publicIpAddressId: null }) },
      cluster: { findFirst: vi.fn().mockResolvedValue({ id: 'cluster-1' }), create: vi.fn() },
      clusterDeployment: { upsert: vi.fn() },
    };
    const vpcService = { ensureVpc: vi.fn().mockResolvedValue(vpc) };
    const notFound = new NotFoundException('No north-south interface for device device-1');
    const deviceService = {
      assertDeviceMapped: vi.fn().mockResolvedValue(undefined),
      assign: vi.fn().mockRejectedValue(notFound),
      unassign: vi.fn().mockRejectedValue(new Error('rollback failed')),
    };
    const provider = Reflect.construct(NetrisClusterProvider, [db, vpcService, deviceService]);

    const error = await provider
      .attach({ deploymentId: 'dep-1', deviceId: 'device-1', organizationId: 'org-1', zoneId: 'zone-1' })
      .catch((e: unknown) => e);

    expect(error).toBe(notFound);
    expect(deviceService.unassign).toHaveBeenCalledTimes(1);
    expect(db.clusterDeployment.upsert).not.toHaveBeenCalled();
  });
});
