import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { BadRequestException, HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ZoneNetworkType } from '@repo/database';
import { HOST_CONTRACT_REGISTRY } from 'src/plugin-host/host-contract-registry';
import { PrismaClient } from 'src/prisma/prisma.client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClusterNetworkService, EAST_WEST_FAILED_CUSTOMER_ERROR } from '../cluster-network.service';

const EAST_WEST = 'hydraos/east-west-fabric/v1';
const NO_SDN_CUSTOMER_ERROR = 'VPC networking is not available for this server. Contact support.';
const MESSAGE = 'Zone zone-1 has no prefix tagged default-host-primary; add one and retry End Rental.';

interface SdnCandidate {
  pluginId: string;
  implementation: object;
}

describe('ClusterNetworkService', () => {
  const prisma = {
    device: { findUnique: vi.fn() },
    deployment: { findUnique: vi.fn() },
    clusterDeployment: { findFirst: vi.fn() },
  };
  const eventBus = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const calls: string[] = [];
  const netris = {
    provider: 'netris',
    attach: vi.fn(async () => {
      calls.push('netris.attach');
      return {
        clusterId: 'netris-cluster',
        ...(netrisPendingReason === undefined ? {} : { pendingReason: netrisPendingReason }),
      };
    }),
    detach: vi.fn(async () => {
      calls.push('netris.detach');
    }),
  };
  const arista = {
    provider: 'arista',
    attach: vi.fn(async () => {
      calls.push('arista.attach');
      return { clusterId: 'arista-cluster' };
    }),
    detach: vi.fn(async () => {
      calls.push('arista.detach');
    }),
  };
  let ufmPendingReason: string | undefined;
  let netrisPendingReason: string | undefined;
  const ufm = {
    provider: 'ufm',
    attach: vi.fn(async () => {
      calls.push('ufm.attach');
      return {
        clusterId: 'ufm-cluster',
        ...(ufmPendingReason === undefined ? {} : { pendingReason: ufmPendingReason }),
      };
    }),
    detach: vi.fn(async () => {
      calls.push('ufm.detach');
    }),
  };
  let sdn: SdnCandidate[];
  let eastWest: Record<string, typeof ufm>;
  let unattached: string | undefined;
  const contracts = {
    provider: (id: string, key?: string) =>
      id === EAST_WEST && key !== undefined && (key in eastWest || key === unattached) ? 'ufm' : undefined,
    get: (id: string, key?: string) => {
      if (id !== EAST_WEST || key === undefined) return undefined;
      if (key === unattached) {
        throw new Error(`"${EAST_WEST}" is bound to ufm, and its implementation is not attached`);
      }
      return eastWest[key];
    },
    all: () => [],
    choose: (_id: string, stored: string | null) => {
      if (stored !== null) {
        const match = sdn.find((candidate) => candidate.pluginId === stored);
        return match === undefined
          ? { status: 'missing', pluginId: stored }
          : { status: 'chosen', pluginId: match.pluginId, implementation: match.implementation };
      }
      if (sdn.length === 0) return { status: 'off' };
      if (sdn.length === 1)
        return { status: 'chosen', pluginId: sdn[0].pluginId, implementation: sdn[0].implementation };
      return { status: 'required', candidates: sdn.map((candidate) => candidate.pluginId) };
    },
  };

  let service: ClusterNetworkService;

  function deviceIn(
    networkType: ZoneNetworkType,
    eastWestNetworkType: string | null,
    vpcCapable = true,
    infinibandPartitionManager: string | null = 'BROKKR',
  ) {
    prisma.device.findUnique.mockResolvedValue({
      zoneId: 'zone-1',
      zone: { networkType, eastWestNetworkType, infinibandPartitionManager },
      server: { vpcCapable },
    });
  }

  function useUfm() {
    eastWest = { INFINIBAND: ufm };
    deviceIn(ZoneNetworkType.VPC, 'INFINIBAND');
  }

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    calls.length = 0;
    ufmPendingReason = undefined;
    netrisPendingReason = undefined;
    sdn = [{ pluginId: 'netris', implementation: netris }];
    eastWest = {};
    unattached = undefined;
    deviceIn(ZoneNetworkType.VPC, null);
    prisma.deployment.findUnique.mockResolvedValue({ customerId: 'org-1' });
    prisma.clusterDeployment.findFirst.mockResolvedValue({ cluster: { provider: 'netris' } });

    const moduleRef = await Test.createTestingModule({
      providers: [
        ClusterNetworkService,
        { provide: PrismaClient, useValue: prisma },
        { provide: PLUGIN_EVENT_BUS, useValue: eventBus },
        { provide: HOST_CONTRACT_REGISTRY, useValue: contracts },
        { provide: 'LoggerServiceClusterNetworkService', useValue: logger },
      ],
    }).compile();
    service = moduleRef.get(ClusterNetworkService);
  });

  it('fails closed on attach when a clusterable device has no deployment id', async () => {
    await expect(service.attach('', 'device-1')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('fails closed on attach when a clusterable device deployment cannot be resolved', async () => {
    prisma.deployment.findUnique.mockResolvedValueOnce(null);

    await expect(service.attach('dep-missing', 'device-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('keeps detach best-effort when deployment cannot be resolved', async () => {
    prisma.deployment.findUnique.mockResolvedValueOnce(null);

    await expect(service.detach('dep-missing', 'device-1')).resolves.toBeUndefined();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('falls back to the only candidate when cluster membership is missing on detach', async () => {
    prisma.clusterDeployment.findFirst.mockResolvedValueOnce(null);

    await expect(service.detach('dep-1', 'device-1')).resolves.toBeUndefined();

    expect(netris.detach).toHaveBeenCalledWith({
      deploymentId: 'dep-1',
      deviceId: 'device-1',
      organizationId: 'org-1',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "No cluster membership for deployment dep-1; falling back to provider 'netris' for detach cleanup",
    );
  });

  it('attaches ufm first and then the only sdn candidate', async () => {
    useUfm();

    await service.attach('dep-1', 'device-1');

    expect(calls).toEqual(['ufm.attach', 'netris.attach']);
    expect(ufm.attach).toHaveBeenCalledWith({
      deploymentId: 'dep-1',
      deviceId: 'device-1',
      organizationId: 'org-1',
      zoneId: 'zone-1',
    });
    expect(eventBus.emit).toHaveBeenCalledWith('cluster.attached', {
      deploymentId: 'dep-1',
      clusterId: 'netris-cluster',
      organizationId: 'org-1',
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('attaches the fabric of a roce zone when a provider holds only the roce key', async () => {
    eastWest = { ROCE: ufm };
    deviceIn(ZoneNetworkType.VPC, 'ROCE');

    await service.attach('dep-1', 'device-1');

    expect(calls).toEqual(['ufm.attach', 'netris.attach']);
  });

  it('fails a vpcCapable attach in a VPC zone with a generic error and logs the detail when no sdn provider is enabled', async () => {
    sdn = [];

    await expect(service.attach('dep-1', 'device-1')).rejects.toThrow(new Error(NO_SDN_CUSTOMER_ERROR));

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('device-1'));
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('zone-1'));
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('hydraos/sdn-provider/v1'));
    expect(calls).toEqual([]);
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('releases the ufm attach when no sdn provider is enabled for a vpcCapable device in a VPC zone', async () => {
    useUfm();
    sdn = [];

    await expect(service.attach('dep-1', 'device-1')).rejects.toThrow(new Error(NO_SDN_CUSTOMER_ERROR));

    expect(calls).toEqual(['ufm.attach', 'ufm.detach']);
  });

  it('attaches nothing in a flat zone with no sdn provider', async () => {
    deviceIn(ZoneNetworkType.FLAT, null);
    sdn = [];

    await expect(service.attach('dep-1', 'device-1')).resolves.toEqual({ pendingReason: null });

    expect(calls).toEqual([]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('attaches nothing for a server that is not vpcCapable in a VPC zone with no sdn provider', async () => {
    deviceIn(ZoneNetworkType.VPC, null, false);
    sdn = [];

    await expect(service.attach('dep-1', 'device-1')).resolves.toEqual({ pendingReason: null });

    expect(calls).toEqual([]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('fails the provision when several sdn candidates remain', async () => {
    sdn = [
      { pluginId: 'arista', implementation: arista },
      { pluginId: 'netris', implementation: netris },
    ];

    await expect(service.attach('dep-1', 'device-1')).rejects.toThrow(
      'Device device-1 is clusterable in zone zone-1, and 2 SDN providers are enabled (arista, netris). ' +
        'No provision can pick one. Disable all but one SDN provider plugin.',
    );

    expect(calls).toEqual([]);
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('releases the ufm attach when the sdn choice is ambiguous', async () => {
    useUfm();
    sdn = [
      { pluginId: 'arista', implementation: arista },
      { pluginId: 'netris', implementation: netris },
    ];

    await expect(service.attach('dep-1', 'device-1')).rejects.toThrow('2 SDN providers are enabled');

    expect(calls).toEqual(['ufm.attach', 'ufm.detach']);
  });

  it('fails the provision when the chosen implementation names another provider than its plugin id', async () => {
    sdn = [{ pluginId: 'netris-v2', implementation: netris }];

    await expect(service.attach('dep-1', 'device-1')).rejects.toThrow(
      "SDN provider plugin netris-v2 names its clusters 'netris'. " +
        'The names must match, or a detach of device device-1 cannot find its provider.',
    );

    expect(netris.attach).not.toHaveBeenCalled();
  });

  it('detaches through the stored provider and reports the detach', async () => {
    await expect(service.detach('dep-1', 'device-1')).resolves.toBeUndefined();

    expect(calls).toEqual(['netris.detach']);
    expect(eventBus.emit).toHaveBeenCalledWith('cluster.detached', {
      deploymentId: 'dep-1',
      clusterId: null,
      organizationId: 'org-1',
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('warns once, skips the sdn detach and still releases the fabric when no sdn provider is enabled', async () => {
    prisma.clusterDeployment.findFirst.mockResolvedValueOnce(null);
    useUfm();
    sdn = [];

    await expect(service.detach('dep-1', 'device-1')).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'No hydraos/sdn-provider/v1 provider is enabled. Skipping the SDN detach of device device-1 ' +
        '(deployment dep-1) in a VPC zone. The wipe continues.',
    );
    expect(calls).toEqual(['ufm.detach']);
  });

  it('warns and skips the sdn detach when several candidates remain and nothing is stored', async () => {
    prisma.clusterDeployment.findFirst.mockResolvedValueOnce(null);
    useUfm();
    sdn = [
      { pluginId: 'arista', implementation: arista },
      { pluginId: 'netris', implementation: netris },
    ];

    await expect(service.detach('dep-1', 'device-1')).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalledWith(
      'Multiple SDN providers registered (arista, netris); ' +
        'cannot select one for detach of device device-1 without cluster membership.',
    );
    expect(calls).toEqual(['ufm.detach']);
  });

  it('warns once and still releases the fabric when the stored sdn provider is not enabled', async () => {
    useUfm();
    sdn = [];

    await expect(service.detach('dep-1', 'device-1')).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "SDN provider 'netris' of deployment dep-1 is not registered. Skipping the SDN detach of device device-1. The wipe continues.",
    );
    expect(calls).toEqual(['ufm.detach']);
  });

  it('runs both detaches when both are bound', async () => {
    useUfm();

    await service.detach('dep-1', 'device-1');

    expect(calls).toEqual(['netris.detach', 'ufm.detach']);
  });

  it('attaches ufm in a flat infiniband zone with no sdn provider', async () => {
    deviceIn(ZoneNetworkType.FLAT, 'INFINIBAND', false);
    eastWest = { INFINIBAND: ufm };

    await expect(service.attach('dep-1', 'device-1')).resolves.toEqual({ pendingReason: null });

    expect(calls).toEqual(['ufm.attach']);
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('reports the fabric apply still pending after netris has attached', async () => {
    ufmPendingReason = 'waiting for the InfiniBand partition 0x1000 apply of host gpu-0001 to verify (plan p-1)';
    useUfm();

    await expect(service.attach('dep-1', 'device-1')).resolves.toEqual({ pendingReason: ufmPendingReason });

    expect(calls).toEqual(['ufm.attach', 'netris.attach']);
  });

  it('returns the pendingReason of an sdn provider and emits cluster.attached only once it is gone', async () => {
    netrisPendingReason = 'waiting for the VPC of netris to come up';

    await expect(service.attach('dep-1', 'device-1')).resolves.toEqual({ pendingReason: netrisPendingReason });
    expect(eventBus.emit).not.toHaveBeenCalledWith('cluster.attached', expect.anything());

    netrisPendingReason = undefined;

    await expect(service.attach('dep-1', 'device-1')).resolves.toEqual({ pendingReason: null });
    expect(eventBus.emit).toHaveBeenCalledWith('cluster.attached', {
      deploymentId: 'dep-1',
      clusterId: 'netris-cluster',
      organizationId: 'org-1',
    });
  });

  it('reports the east-west reason when the fabric and the sdn provider are both pending', async () => {
    ufmPendingReason = 'fabric apply pending';
    netrisPendingReason = 'sdn pending';
    useUfm();

    await expect(service.attach('dep-1', 'device-1')).resolves.toEqual({ pendingReason: 'fabric apply pending' });
  });

  it('reports nothing pending when no fabric provider takes part', async () => {
    await expect(service.attach('dep-1', 'device-1')).resolves.toEqual({ pendingReason: null });

    expect(calls).toEqual(['netris.attach']);
  });

  it.each([null, 'ROCE', 'ETHERNET'])(
    'attaches no ufm partition in a zone whose east-west type is %s and only offers it the release',
    async (type) => {
      deviceIn(ZoneNetworkType.FLAT, type, false);
      eastWest = { INFINIBAND: ufm };

      await service.attach('dep-1', 'device-1');
      await service.detach('dep-1', 'device-1');

      expect(calls).toEqual(['ufm.detach']);
    },
  );

  it.each([null, 'NETRIS'])(
    'attaches no ufm partition in an infiniband zone whose partitions are managed by %s',
    async (manager) => {
      eastWest = { INFINIBAND: ufm };
      deviceIn(ZoneNetworkType.VPC, 'INFINIBAND', true, manager);

      await service.attach('dep-1', 'device-1');
      await service.detach('dep-1', 'device-1');

      expect(calls).toEqual(['netris.attach', 'netris.detach', 'ufm.detach']);
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining(`managed by ${manager ?? 'nobody'}`));
    },
  );

  it.each([
    [
      'a zone that is not infiniband',
      {
        zoneId: 'zone-2',
        zone: { networkType: ZoneNetworkType.FLAT, eastWestNetworkType: null, infinibandPartitionManager: null },
        server: { vpcCapable: false },
      },
    ],
    ['no zone', { zoneId: null, zone: null, server: { vpcCapable: false } }],
  ])('asks ufm to release the partition of a host that moved to %s mid-rental', async (_where, device) => {
    eastWest = { INFINIBAND: ufm };
    prisma.device.findUnique.mockResolvedValue(device);

    await service.detach('dep-1', 'device-1');

    expect(ufm.detach).toHaveBeenCalledWith({ deploymentId: 'dep-1', deviceId: 'device-1', organizationId: 'org-1' });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('offers ufm no release for a deployment that is gone', async () => {
    eastWest = { INFINIBAND: ufm };
    deviceIn(ZoneNetworkType.FLAT, null, false);
    prisma.deployment.findUnique.mockResolvedValue(null);

    await service.detach('dep-1', 'device-1');

    expect(ufm.detach).not.toHaveBeenCalled();
  });

  it('still releases the fabric when the sdn detach lookup throws', async () => {
    useUfm();
    prisma.device.findUnique.mockRejectedValueOnce(new Error('database gone'));

    await expect(service.detach('dep-1', 'device-1')).resolves.toBeUndefined();

    expect(calls).toEqual(['ufm.detach']);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('database gone'));
  });

  it.each([
    ['INFINIBAND', 'NETRIS'],
    ['INFINIBAND', null],
    ['ROCE', 'BROKKR'],
  ])('leaves a %s zone managed by %s alone when no east-west provider is bound', async (type, manager) => {
    deviceIn(ZoneNetworkType.FLAT, type, false, manager);

    await expect(service.attach('dep-1', 'device-1')).resolves.toEqual({ pendingReason: null });
    await service.detach('dep-1', 'device-1');

    expect(prisma.deployment.findUnique).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('fails the attach closed with a generic error when no provider can write a BROKKR infiniband zone', async () => {
    deviceIn(ZoneNetworkType.VPC, 'INFINIBAND', true, 'BROKKR');

    await expect(service.attach('dep-1', 'device-1')).rejects.toThrow(
      new Error('InfiniBand networking is not available for this server. Contact support.'),
    );

    expect(calls).toEqual([]);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Zone zone-1 is INFINIBAND'));
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('device-1 (deployment dep-1)'));
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('HYDRAOS_PLUGIN_UFM_ENABLED=true'));
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('warns and still runs the sdn detach when no provider can release a BROKKR infiniband zone', async () => {
    deviceIn(ZoneNetworkType.VPC, 'INFINIBAND', true, 'BROKKR');

    await expect(service.detach('dep-1', 'device-1')).resolves.toBeUndefined();

    expect(calls).toEqual(['netris.detach']);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping the partition release of device device-1'));
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('refuses the attach before netris runs when ufm refuses', async () => {
    useUfm();
    ufm.attach.mockRejectedValueOnce(new Error('Host gpu-1 has no InfiniBand GUIDs recorded'));

    await expect(service.attach('dep-1', 'device-1')).rejects.toThrow(new Error(EAST_WEST_FAILED_CUSTOMER_ERROR));

    expect(netris.attach).not.toHaveBeenCalled();
    expect(ufm.detach).not.toHaveBeenCalled();
  });

  it.each([
    'Zone zone-1 has no P_Key range configured (UFM_PKEY_RANGES); refusing to allocate a partition',
    "Host gpu-1 (device-1) still belongs to another rental's partition: a088c20300e10101 in partition 0x1001 " +
      '(deployment 9b2f7c1e-5d44-4c1a-9f0e-3a6b8d2e7f10). That release must succeed before the host can join',
    'ufm_unreachable: GET https://10.20.0.5:9443/ufmRest/app/ufm_version timed out',
  ])('tells the customer nothing of the ufm refusal "%s" and logs all of it', async (refusal) => {
    useUfm();
    ufm.attach.mockRejectedValueOnce(new Error(refusal));

    const failure = await service.attach('dep-1', 'device-1').catch((error: unknown) => error);

    const text = failure instanceof Error ? failure.message : String(failure);
    expect(text).toBe(EAST_WEST_FAILED_CUSTOMER_ERROR);
    for (const internal of ['UFM_', 'https://', '0x1001', '9b2f7c1e-5d44-4c1a-9f0e-3a6b8d2e7f10', 'a088c203']) {
      expect(text).not.toContain(internal);
    }
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(`device device-1 (deployment dep-1)`));
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(refusal));
  });

  it('releases the ufm attach when netris then fails', async () => {
    useUfm();
    netris.attach.mockRejectedValueOnce(new Error('netris down'));

    await expect(service.attach('dep-1', 'device-1')).rejects.toThrow('netris down');

    expect(calls).toEqual(['ufm.attach', 'ufm.detach']);
  });

  it('fails the attach when the deployment cannot be resolved for ufm', async () => {
    deviceIn(ZoneNetworkType.FLAT, 'INFINIBAND', false);
    eastWest = { INFINIBAND: ufm };
    prisma.deployment.findUnique.mockResolvedValueOnce(null);

    await expect(service.attach('dep-missing', 'device-1')).rejects.toBeInstanceOf(NotFoundException);
    expect(ufm.attach).not.toHaveBeenCalled();
  });

  it('never lets a ufm detach failure block the wipe', async () => {
    deviceIn(ZoneNetworkType.FLAT, 'INFINIBAND', false);
    eastWest = { INFINIBAND: ufm };
    ufm.detach.mockRejectedValueOnce(new Error('zone controller queue down'));

    await expect(service.detach('dep-1', 'device-1')).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('zone controller queue down'));
  });

  it('fails the attach when the bound fabric provider is not attached', async () => {
    deviceIn(ZoneNetworkType.VPC, 'INFINIBAND');
    unattached = 'INFINIBAND';

    await expect(service.attach('dep-1', 'device-1')).rejects.toThrow(/its implementation is not attached/);

    expect(netris.attach).not.toHaveBeenCalled();
  });

  // The 409 on a default-host config gap must reach LifecycleService.requestDeprovision verbatim: the
  // customer route answers HTTP 409 while non-Http and 5xx provider failures stay best-effort.
  it('propagates a provider 4xx HttpException from detach only with propagateClientErrors', async () => {
    const refusal = new HttpException(MESSAGE, HttpStatus.CONFLICT);
    netris.detach.mockRejectedValue(refusal);

    await expect(service.detach('dep-1', 'device-1', { propagateClientErrors: true })).rejects.toBe(refusal);
    await expect(service.detach('dep-1', 'device-1')).resolves.toBeUndefined();

    expect(netris.detach).toHaveBeenCalledTimes(2);
  });

  it('still swallows a provider 5xx and a plain Error even with propagateClientErrors', async () => {
    netris.detach.mockRejectedValueOnce(new HttpException('netris exploded', HttpStatus.INTERNAL_SERVER_ERROR));
    netris.detach.mockRejectedValueOnce(new Error('netris down'));

    await expect(service.detach('dep-1', 'device-1', { propagateClientErrors: true })).resolves.toBeUndefined();
    await expect(service.detach('dep-1', 'device-1', { propagateClientErrors: true })).resolves.toBeUndefined();

    expect(eventBus.emit).not.toHaveBeenCalledWith('cluster.detached', expect.anything());
  });
});
