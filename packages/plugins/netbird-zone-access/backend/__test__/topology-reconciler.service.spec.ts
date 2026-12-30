import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LEDGER_KINDS } from '../../ledger-kinds';
import { type NetbirdZoneAccessConfig, ReconcileKindSchema } from '../../schemas';
import type { BridgeIdentity, HydraOsStateReader, ZoneRow } from '../hydraos-state.reader';
import type { NetbirdApiClient } from '../netbird-api.client';
import type { LedgerRepository } from '../netbird-ledger.repository';
import { NetbirdLocks, zoneLockKey } from '../netbird-locks';
import { MAX_TEARDOWNS_PER_RUN, TopologyReconcilerService } from '../netbird-topology-reconciler.service';
import type { NetworkResourceRepository } from '../network-resource.repository';
import { memoryRedis } from './plan-mode.harness';

const CONFIG: NetbirdZoneAccessConfig = {
  apiBaseUrl: 'https://api.netbird.io',
  apiToken: 'token',
  sharedGroupBridges: 'Brokkr Bridges',
  sharedGroupSupport: 'Support Agents',
  mode: 'apply',
  adminOrganizationId: '',
  routerMasquerade: true,
};

const ZONE = {
  id: '11111111-1111-1111-1111-111111111111',
  name: 'zone-a',
  uuidSuffix: 'a1b2c3',
  networkType: 'FLAT' as const,
  deletedAt: null,
  approvalState: 'APPROVED' as const,
};
const VPC_ZONE = { ...ZONE, networkType: 'VPC' as const };
const DELETED_ZONE = {
  ...ZONE,
  id: '44444444-4444-4444-8444-444444444444',
  name: 'zone-d',
  uuidSuffix: 'd4d4d4',
  deletedAt: new Date('2026-11-01T00:00:00Z'),
};
const ZONE_NAME = 'Brokkr Zone (a1b2c3) - zone-a';
const ZCTRL_DEVICE_A = '55555555-5555-4555-8555-555555555555';
const ZCTRL_DEVICE_B = '66666666-6666-4666-8666-666666666666';
const NEW_ZONE_GROUP = `new-${ZONE_NAME}`;
const FAST_LOCKS = { ttlSeconds: 60, waitMs: 5_000, pollMs: 1 };

const SHARED_GROUPS = [
  { id: 'grp-bridges', name: 'Brokkr Bridges' },
  { id: 'grp-support', name: 'Support Agents' },
];

interface LiveGroup {
  id: string;
  name: string;
  peers: Array<string | { id: string }>;
  resources: Array<{ id: string; type: string }>;
}

function liveGroup(id: string): LiveGroup {
  return { id, name: `live-${id}`, peers: [], resources: [] };
}

interface SavedPolicy {
  name: string;
  rules: Array<{ sources: string[]; destinations: string[] }>;
}

function makeNetbird() {
  const savedPolicies = new Map<string, SavedPolicy>();
  return {
    savedPolicies,
    listGroups: vi.fn().mockResolvedValue(SHARED_GROUPS),
    listNetworks: vi.fn().mockResolvedValue([]),
    listPolicies: vi.fn().mockResolvedValue([]),
    listPeers: vi.fn().mockResolvedValue([]),
    getGroup: vi.fn(async (id: string) => liveGroup(id)),
    getPolicy: vi.fn(async (id: string) => ({ id, enabled: true, ...savedPolicies.get(id) })),
    updateGroup: vi.fn(async (group: { id: string }, name: string, _peers: string[]) => ({ id: group.id, name })),
    updateNetwork: vi.fn(async (id: string, name: string) => ({ id, name })),
    updatePolicy: vi.fn(async (id: string, spec: SavedPolicy) => {
      savedPolicies.set(id, spec);
      return { id, name: spec.name, enabled: true };
    }),
    createGroup: vi.fn(async (name: string) => ({ id: `new-${name}`, name })),
    deleteGroup: vi.fn().mockResolvedValue(undefined),
    createNetwork: vi.fn(async (name: string) => ({ id: 'net-1', name })),
    deleteNetwork: vi.fn().mockResolvedValue(undefined),
    createRouter: vi.fn().mockResolvedValue({ id: 'router-1' }),
    updateRouter: vi.fn(async (_networkId: string, id: string, peerGroupId: string) => ({
      id,
      peer_groups: [peerGroupId],
    })),
    listRouters: vi.fn().mockResolvedValue([]),
    deleteRouter: vi.fn().mockResolvedValue(undefined),
    createNetworkResource: vi.fn(async (_networkId: string, _name: string, address: string, _groups: string[]) => ({
      id: `res-${address}`,
      address,
    })),
    listNetworkResources: vi.fn().mockResolvedValue([]),
    updateNetworkResource: vi.fn(async (_networkId: string, id: string, spec: { name: string; address: string }) => ({
      id,
      name: spec.name,
      address: spec.address,
      groups: [],
    })),
    deleteNetworkResource: vi.fn().mockResolvedValue(undefined),
    createPolicy: vi.fn(async (spec: SavedPolicy) => {
      savedPolicies.set(`pol-${spec.name}`, spec);
      return { id: `pol-${spec.name}`, name: spec.name, enabled: true };
    }),
    deletePolicy: vi.fn().mockResolvedValue(undefined),
    createSetupKey: vi.fn(),
    deleteSetupKey: vi.fn(),
  };
}

type Netbird = ReturnType<typeof makeNetbird>;

interface LabelledPrefix {
  cidr: string;
  label: string;
}

type PrefixInput = string | LabelledPrefix;

function labelled(prefixes: PrefixInput[], label: string): LabelledPrefix[] {
  return prefixes.map((prefix) => (typeof prefix === 'string' ? { cidr: prefix, label } : prefix));
}

function makeState(
  overrides: {
    zones?: ZoneRow[];
    deletedZones?: ZoneRow[];
    management?: PrefixInput[];
    vpc?: PrefixInput[];
    zctrls?: BridgeIdentity[];
  } = {},
) {
  const rows = [...(overrides.zones ?? [ZONE]), ...(overrides.deletedZones ?? [])];
  return {
    getZoneZctrlIdentities: vi.fn().mockResolvedValue(overrides.zctrls ?? []),
    getActiveZones: vi.fn().mockResolvedValue(overrides.zones ?? [ZONE]),
    getZoneById: vi.fn(
      async (id: string) => (overrides.zones ?? [ZONE]).find((zone) => zone.id === id && zone.deletedAt === null) ?? null,
    ),
    getZoneByIdWithDeleted: vi.fn(async (id: string) => rows.find((zone) => zone.id === id) ?? null),
    getZonesByIdWithDeleted: vi.fn(async (ids: string[]) => rows.filter((zone) => ids.includes(zone.id))),
    getZoneManagementPrefixes: vi
      .fn()
      .mockResolvedValue(labelled(overrides.management ?? ['10.0.0.0/24'], 'Management')),
    getZoneVpcSubnets: vi.fn().mockResolvedValue(labelled(overrides.vpc ?? [], 'Common')),
  };
}

function makeLedger(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    store,
    get: vi.fn(async (_zoneId: string, kind: string) =>
      store.has(kind)
        ? {
            id: `ledger-${kind}`,
            zoneId: _zoneId,
            kind,
            externalId: store.get(kind)!,
            createdAt: new Date(),
            updatedAt: new Date(),
          }
        : null,
    ),
    listAll: vi.fn(async () =>
      [...store.entries()].map(([kind, externalId]) => ({
        id: `ledger-${kind}`,
        zoneId: ZONE.id,
        kind,
        externalId,
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
    ),
    upsert: vi.fn(async (_zoneId: string, kind: string, externalId: string) => {
      store.set(kind, externalId);
      return { id: `ledger-${kind}`, zoneId: _zoneId, kind, externalId, createdAt: new Date(), updatedAt: new Date() };
    }),
    delete: vi.fn(async (_zoneId: string, kind: string) => {
      store.delete(kind);
    }),
    listZoneIds: vi.fn(async (kinds: readonly string[]) =>
      [...store.keys()].some((kind) => kinds.includes(kind)) ? [ZONE.id] : [],
    ),
    listByKind: vi.fn(async (kind: string) =>
      store.has(kind)
        ? [
            {
              id: `ledger-${kind}`,
              zoneId: ZONE.id,
              kind,
              externalId: store.get(kind)!,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ]
        : [],
    ),
  };
}

function makeZoneLedger() {
  const ledger = makeLedger();
  const key = (zoneId: string, kind: string) => `${zoneId}/${kind}`;
  const row = (zoneId: string, kind: string, externalId: string) => ({
    id: `ledger-${kind}`,
    zoneId,
    kind,
    externalId,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  ledger.get.mockImplementation(async (zoneId: string, kind: string) => {
    const externalId = ledger.store.get(key(zoneId, kind));
    return externalId === undefined ? null : row(zoneId, kind, externalId);
  });
  ledger.upsert.mockImplementation(async (zoneId: string, kind: string, externalId: string) => {
    ledger.store.set(key(zoneId, kind), externalId);
    return row(zoneId, kind, externalId);
  });
  ledger.delete.mockImplementation(async (zoneId: string, kind: string) => {
    ledger.store.delete(key(zoneId, kind));
  });
  ledger.listZoneIds.mockImplementation(async (kinds: readonly string[]) => [
    ...new Set(
      [...ledger.store.keys()]
        .map((stored) => stored.split('/'))
        .flatMap(([zoneId, kind]) => (zoneId !== undefined && kind !== undefined && kinds.includes(kind) ? [zoneId] : [])),
    ),
  ]);
  ledger.listByKind.mockImplementation(async (kind: string) =>
    [...ledger.store.entries()].flatMap(([stored, externalId]) => {
      const [zoneId, storedKind] = stored.split('/');
      return zoneId !== undefined && storedKind === kind ? [row(zoneId, kind, externalId)] : [];
    }),
  );
  return ledger;
}

function makeNetworkResources(initial: Array<{ address: string; externalId: string }> = []) {
  const store = new Map<string, string>(initial.map((r) => [r.address, r.externalId]));
  return {
    store,
    listByZone: vi.fn(async (zoneId: string) =>
      [...store.entries()].map(([address, externalId]) => ({ zoneId, address, externalId })),
    ),
    upsert: vi.fn(async (_zoneId: string, address: string, externalId: string) => {
      store.set(address, externalId);
    }),
    delete: vi.fn(async (_zoneId: string, address: string) => {
      store.delete(address);
    }),
  };
}

const CONVERGED = { zoneGroup: 'g-zone', network: 'net-1', router: 'router-1', policySupport: 'pol-2' };

const RULE = { enabled: true, action: 'accept', bidirectional: true, protocol: 'all' };

function liveResource(id: string, address: string, name: string, groups: string[] = ['g-zone']) {
  return { id, name, address, enabled: true, groups: groups.map((groupId) => ({ id: groupId })) };
}

function supportPolicy(id: string, destinations: string[], sources: string[] = ['grp-support'], name = ZONE_NAME) {
  return { id, name, enabled: true, rules: [{ ...RULE, name: 'support', sources, destinations }] };
}

function makeGrants() {
  return { revokeActiveForZone: vi.fn(async (_zoneId: string) => undefined) };
}

function makeZctrlKeys(initial: Array<{ zoneId: string; bridgeId: string; externalId: string }> = []) {
  const rows = [...initial];
  return {
    rows,
    listByZone: vi.fn(async (zoneId: string) => rows.filter((row) => row.zoneId === zoneId)),
    listZoneIds: vi.fn(async () => [...new Set(rows.map((row) => row.zoneId))].sort()),
    delete: vi.fn(async (externalId: string) => {
      const position = rows.findIndex((row) => row.externalId === externalId);
      if (position >= 0) rows.splice(position, 1);
    }),
  };
}

function build(
  netbird: Netbird,
  state: ReturnType<typeof makeState>,
  ledger: ReturnType<typeof makeLedger>,
  resources: ReturnType<typeof makeNetworkResources> = makeNetworkResources(),
  config: NetbirdZoneAccessConfig = CONFIG,
  grants: ReturnType<typeof makeGrants> = makeGrants(),
  zctrlKeys: ReturnType<typeof makeZctrlKeys> = makeZctrlKeys(),
  locks: NetbirdLocks = new NetbirdLocks(memoryRedis(), FAST_LOCKS),
) {
  return new TopologyReconcilerService(
    netbird as unknown as NetbirdApiClient,
    state as unknown as HydraOsStateReader,
    ledger as unknown as LedgerRepository,
    resources as unknown as NetworkResourceRepository,
    config,
    grants,
    zctrlKeys,
    locks,
  );
}

function writes(netbird: Netbird) {
  return [
    netbird.createGroup,
    netbird.updateGroup,
    netbird.deleteGroup,
    netbird.createNetwork,
    netbird.updateNetwork,
    netbird.deleteNetwork,
    netbird.createRouter,
    netbird.updateRouter,
    netbird.deleteRouter,
    netbird.createNetworkResource,
    netbird.updateNetworkResource,
    netbird.deleteNetworkResource,
    netbird.createPolicy,
    netbird.updatePolicy,
    netbird.deletePolicy,
    netbird.deleteSetupKey,
  ];
}

const LEGACY_APP_SUPPORT = 'support,ai-infra,dc-ops';

function legacyAppAccount(netbird: Netbird) {
  const zoneGroupRef = { id: 'g-zone-live', name: ZONE_NAME, peers_count: 1, resources_count: 2, issued: 'api' };
  const people = ['support', 'ai-infra', 'dc-ops'].map((name) => ({
    id: `grp-team-${name}`,
    name,
    peers: [],
    resources: [],
    issued: 'jwt',
  }));
  netbird.listGroups.mockResolvedValue([
    { id: 'grp-bridges', name: 'Brokkr Bridges', peers: [{ id: 'peer-b1', name: 'bridge-1' }], resources: [] },
    { id: 'grp-support', name: 'Support Agents', peers: [{ id: 'peer-s1', name: 'laptop-1' }], resources: [] },
    ...people,
    {
      id: 'g-zone-live',
      name: ZONE_NAME,
      peers: [{ id: 'peer-b1', name: 'bridge-1' }],
      resources: [
        { id: 'res-mgmt', type: 'subnet' },
        { id: 'res-common', type: 'subnet' },
      ],
      issued: 'api',
    },
  ]);
  netbird.listNetworks.mockResolvedValue([
    { id: 'net-live', name: ZONE_NAME, description: '', routers: ['router-live'], resources: ['res-mgmt'] },
  ]);
  netbird.listRouters.mockResolvedValue([
    {
      id: 'router-live',
      network_id: 'net-live',
      peer: '',
      peer_groups: ['g-zone-live'],
      metric: 9999,
      masquerade: true,
      enabled: true,
    },
  ]);
  netbird.listNetworkResources.mockResolvedValue([
    {
      id: 'res-mgmt',
      type: 'subnet',
      name: 'a1b2c3-bmc-10.0.0.0/24',
      description: '',
      address: '10.0.0.0/24',
      enabled: true,
      groups: [zoneGroupRef],
    },
    {
      id: 'res-common',
      type: 'subnet',
      name: 'a1b2c3-common-192.168.0.0/24',
      description: '',
      address: '192.168.0.0/24',
      enabled: true,
      groups: [zoneGroupRef],
    },
  ]);
  const sourceRefs = people.map(({ id, name }) => ({ id, name, peers_count: 0, issued: 'jwt' }));
  netbird.listPolicies.mockResolvedValue([
    {
      id: 'pol-live',
      name: ZONE_NAME,
      description: '',
      enabled: true,
      source_posture_checks: [],
      rules: [
        {
          id: 'rule-live',
          name: 'support',
          description: '',
          enabled: true,
          action: 'accept',
          bidirectional: true,
          protocol: 'all',
          sources: sourceRefs,
          destinations: [zoneGroupRef],
        },
      ],
    },
  ]);
}

const LEGACY_APP_LEDGER = {
  zoneGroup: 'g-zone-live',
  network: 'net-live',
  router: 'router-live',
  policySupport: 'pol-live',
  bridgeRole: 'a1b2c3',
};

const LEGACY_APP_RESOURCES = [
  { address: '10.0.0.0/24', externalId: 'res-mgmt' },
  { address: '192.168.0.0/24', externalId: 'res-common' },
];

const LEGACY_APP_ZONE = {
  zones: [VPC_ZONE],
  management: [{ cidr: '10.0.0.0/24', label: 'BMC Management' }],
  vpc: ['192.168.0.0/24'],
};

const LEGACY_ROWS = {
  bridgeGroup: 'g-legacy-bridge',
  hostsGroup: 'g-legacy-hosts',
  policyBridgeHosts: 'pol-bridge-hosts',
  policyHydraAdmins: 'pol-hydra-admins',
};

describe('TopologyReconcilerService', () => {
  let netbird: Netbird;

  beforeEach(() => {
    netbird = makeNetbird();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('against an empty NetBird account', () => {
    it('creates exactly the zone group, the network, its router, the resources and one support policy', async () => {
      const service = build(netbird, makeState(), makeLedger());

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.createGroup).toHaveBeenCalledExactlyOnceWith(ZONE_NAME);
      expect(netbird.createNetwork).toHaveBeenCalledExactlyOnceWith(ZONE_NAME);
      expect(netbird.createRouter).toHaveBeenCalledExactlyOnceWith('net-1', NEW_ZONE_GROUP);
      expect(netbird.createNetworkResource).toHaveBeenCalledExactlyOnceWith(
        'net-1',
        'a1b2c3-mgmt-10.0.0.0/24',
        '10.0.0.0/24',
        [NEW_ZONE_GROUP],
      );
      expect(netbird.createPolicy).toHaveBeenCalledExactlyOnceWith({
        name: ZONE_NAME,
        enabled: true,
        rules: [
          {
            name: 'support',
            enabled: true,
            action: 'accept',
            bidirectional: true,
            protocol: 'all',
            sources: ['grp-support'],
            destinations: [NEW_ZONE_GROUP],
          },
        ],
      });
      expect(netbird.updateGroup).not.toHaveBeenCalled();
      expect(netbird.deleteGroup).not.toHaveBeenCalled();
      expect(netbird.deletePolicy).not.toHaveBeenCalled();
      expect(result).toEqual({
        zoneId: ZONE.id,
        createdKinds: ['zoneGroup', 'network', 'router', 'networkResource', 'policySupport'],
        updatedKinds: [],
        deletedKinds: [],
        tornDown: false,
      });
    });

    it('creates the same object set for a VPC zone and puts every VPC subnet in the zone group', async () => {
      const state = makeState({
        zones: [VPC_ZONE],
        management: ['10.0.0.0/24'],
        vpc: ['192.168.0.0/24', '172.16.0.0/24'],
      });
      const service = build(netbird, state, makeLedger());

      const result = await service.reconcileZone(ZONE.id);

      expect(state.getZoneVpcSubnets).toHaveBeenCalledWith(ZONE.id);
      expect(netbird.createNetworkResource.mock.calls).toEqual([
        ['net-1', 'a1b2c3-mgmt-10.0.0.0/24', '10.0.0.0/24', [NEW_ZONE_GROUP]],
        ['net-1', 'a1b2c3-common-192.168.0.0/24', '192.168.0.0/24', [NEW_ZONE_GROUP]],
        ['net-1', 'a1b2c3-common-172.16.0.0/24', '172.16.0.0/24', [NEW_ZONE_GROUP]],
      ]);
      expect(netbird.createGroup).toHaveBeenCalledOnce();
      expect(netbird.createPolicy).toHaveBeenCalledOnce();
      expect(result.createdKinds).toEqual(['zoneGroup', 'network', 'router', 'networkResource', 'policySupport']);
    });

    it('names the objects after the zone id when the zone has no uuid suffix', async () => {
      const bare = { ...ZONE, uuidSuffix: null };
      const service = build(netbird, makeState({ zones: [bare] }), makeLedger());

      await service.reconcileZone(ZONE.id);

      const name = `Brokkr Zone (${ZONE.id}) - zone-a`;
      expect(netbird.createGroup).toHaveBeenCalledExactlyOnceWith(name);
      expect(netbird.createNetwork).toHaveBeenCalledExactlyOnceWith(name);
      expect(netbird.createPolicy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name }));
      expect(netbird.createNetworkResource).toHaveBeenCalledWith(
        'net-1',
        `${ZONE.id}-mgmt-10.0.0.0/24`,
        '10.0.0.0/24',
        [`new-${name}`],
      );
    });

    it('plans every write in order and sends none', async () => {
      const ledger = makeLedger();
      const resources = makeNetworkResources();
      const service = build(netbird, makeState(), ledger, resources);

      const result = await service.planZone(ZONE.id);

      expect(result.plan).toEqual([
        { op: 'create', target: 'group', name: ZONE_NAME },
        { op: 'create', target: 'network', name: ZONE_NAME },
        { op: 'create', target: 'router' },
        { op: 'create', target: 'networkResource', name: 'a1b2c3-mgmt-10.0.0.0/24' },
        { op: 'create', target: 'policy', name: ZONE_NAME },
      ]);
      expect(result.createdKinds).toEqual(['zoneGroup', 'network', 'router', 'networkResource', 'policySupport']);
      for (const write of writes(netbird)) expect(write).not.toHaveBeenCalled();
      expect(netbird.getGroup).not.toHaveBeenCalledWith(expect.stringMatching(/^plan:/));
      expect(netbird.getPolicy).not.toHaveBeenCalled();
      expect(ledger.store.size).toBe(0);
      expect(resources.store.size).toBe(0);
    });
  });

  describe('against the objects brokkr-app created', () => {
    it('plans no change when the ledger came over with them', async () => {
      legacyAppAccount(netbird);
      const service = build(
        netbird,
        makeState(LEGACY_APP_ZONE),
        makeLedger(LEGACY_APP_LEDGER),
        makeNetworkResources(LEGACY_APP_RESOURCES),
        { ...CONFIG, sharedGroupSupport: LEGACY_APP_SUPPORT },
      );

      const result = await service.planZone(ZONE.id);

      expect(result).toEqual({
        zoneId: ZONE.id,
        createdKinds: [],
        updatedKinds: [],
        deletedKinds: [],
        tornDown: false,
        plan: [],
      });
    });

    it('adopts every object by name with no ledger and plans no write to NetBird', async () => {
      legacyAppAccount(netbird);
      const service = build(netbird, makeState(LEGACY_APP_ZONE), makeLedger(), undefined, {
        ...CONFIG,
        sharedGroupSupport: LEGACY_APP_SUPPORT,
      });

      const result = await service.planZone(ZONE.id);

      expect(result.plan).toEqual([]);
      expect(result.createdKinds).toEqual([]);
      expect(result.deletedKinds).toEqual([]);
    });

    it('records the live ids in the ledger and sends no write when it adopts them', async () => {
      legacyAppAccount(netbird);
      const ledger = makeLedger();
      const resources = makeNetworkResources();
      const service = build(netbird, makeState(LEGACY_APP_ZONE), ledger, resources, {
        ...CONFIG,
        sharedGroupSupport: LEGACY_APP_SUPPORT,
      });

      const result = await service.reconcileZone(ZONE.id);

      for (const write of writes(netbird)) expect(write).not.toHaveBeenCalled();
      expect(Object.fromEntries(ledger.store)).toEqual({
        zoneGroup: 'g-zone-live',
        network: 'net-live',
        router: 'router-live',
        policySupport: 'pol-live',
      });
      expect(Object.fromEntries(resources.store)).toEqual({
        '10.0.0.0/24': 'res-mgmt',
        '192.168.0.0/24': 'res-common',
      });
      expect(result.updatedKinds).toEqual(['zoneGroup', 'network', 'router', 'networkResource', 'policySupport']);
      expect(result.createdKinds).toEqual([]);
    });

    it('deletes the retired objects of a zone brokkr-app built before the zone controller-only layout', async () => {
      legacyAppAccount(netbird);
      const listed = await netbird.listNetworkResources('net-live');
      netbird.listNetworkResources.mockResolvedValue(
        listed.map((resource: { groups: Array<{ id: string }> }) => ({
          ...resource,
          groups: [...resource.groups, { id: 'g-legacy-hosts' }],
        })),
      );
      const ledger = makeLedger({ ...LEGACY_APP_LEDGER, ...LEGACY_ROWS });
      const service = build(netbird, makeState(LEGACY_APP_ZONE), ledger, makeNetworkResources(LEGACY_APP_RESOURCES), {
        ...CONFIG,
        sharedGroupSupport: LEGACY_APP_SUPPORT,
      });

      const result = await service.planZone(ZONE.id);

      expect(result.plan).toEqual([
        { op: 'update', target: 'networkResource', name: 'a1b2c3-bmc-10.0.0.0/24', id: 'res-mgmt' },
        { op: 'update', target: 'networkResource', name: 'a1b2c3-common-192.168.0.0/24', id: 'res-common' },
        { op: 'delete', target: 'policy', id: 'pol-bridge-hosts' },
        { op: 'delete', target: 'policy', id: 'pol-hydra-admins' },
        { op: 'delete', target: 'group', id: 'g-legacy-bridge' },
        { op: 'delete', target: 'group', id: 'g-legacy-hosts' },
      ]);
      expect(result.deletedKinds).toEqual(['policyBridgeHosts', 'policyHydraAdmins', 'bridgeGroup', 'hostsGroup']);
      expect(ledger.store.size).toBe(Object.keys(LEGACY_APP_LEDGER).length + Object.keys(LEGACY_ROWS).length);
    });
  });

  describe('the retired per-zone layout', () => {
    it('deletes the ledgered zone controller and hosts groups and their two policies, and drops the rows', async () => {
      const ledger = makeLedger({ ...CONVERGED, ...LEGACY_ROWS });
      const service = build(netbird, makeState(), ledger, makeNetworkResources());

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.deletePolicy.mock.calls).toEqual([['pol-bridge-hosts'], ['pol-hydra-admins']]);
      expect(netbird.deleteGroup.mock.calls).toEqual([['g-legacy-bridge'], ['g-legacy-hosts']]);
      expect(netbird.deletePolicy.mock.invocationCallOrder[1]!).toBeLessThan(
        netbird.deleteGroup.mock.invocationCallOrder[0]!,
      );
      expect(Object.fromEntries(ledger.store)).toEqual(CONVERGED);
      expect(result.deletedKinds).toEqual(['policyBridgeHosts', 'policyHydraAdmins', 'bridgeGroup', 'hostsGroup']);
      expect(result.tornDown).toBe(false);
    });

    it('takes a retired group off a resource before it deletes the group', async () => {
      const ledger = makeLedger({ ...CONVERGED, hostsGroup: 'g-legacy-hosts' });
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      netbird.listNetworkResources.mockResolvedValue([
        liveResource('res-1', '10.0.0.0/24', 'a1b2c3-mgmt-10.0.0.0/24', ['g-legacy-hosts', 'grp-support', 'grp-ops']),
      ]);
      const service = build(netbird, makeState(), ledger, resources);

      await service.reconcileZone(ZONE.id);

      expect(netbird.updateNetworkResource).toHaveBeenCalledExactlyOnceWith('net-1', 'res-1', {
        name: 'a1b2c3-mgmt-10.0.0.0/24',
        description: undefined,
        address: '10.0.0.0/24',
        enabled: true,
        groups: ['grp-ops', 'grp-support', 'g-zone'],
      });
      expect(netbird.updateNetworkResource.mock.invocationCallOrder[0]!).toBeLessThan(
        netbird.deleteGroup.mock.invocationCallOrder[0]!,
      );
      expect(netbird.deleteGroup).toHaveBeenCalledExactlyOnceWith('g-legacy-hosts');
    });

    it('repoints a ledgered router parked on the retired zone controller group before it deletes the group', async () => {
      const ledger = makeLedger({ ...CONVERGED, bridgeGroup: 'g-legacy-bridge' });
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-legacy-bridge'] }]);
      const service = build(netbird, makeState(), ledger);

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.updateRouter).toHaveBeenCalledExactlyOnceWith('net-1', 'router-1', 'g-zone');
      expect(netbird.updateRouter.mock.invocationCallOrder[0]!).toBeLessThan(
        netbird.deleteGroup.mock.invocationCallOrder[0]!,
      );
      expect(result.updatedKinds).toContain('router');
      expect(result.deletedKinds).toEqual(['bridgeGroup']);
    });

    it('adopts a router on the retired zone controller group with no router row and repoints it to the zone group', async () => {
      const ledger = makeLedger({ zoneGroup: 'g-zone', network: 'net-1', bridgeGroup: 'g-legacy-bridge' });
      netbird.listRouters.mockResolvedValue([{ id: 'router-legacy', peer_groups: ['g-legacy-bridge'] }]);
      const service = build(netbird, makeState(), ledger);

      await service.reconcileZone(ZONE.id);

      expect(netbird.createRouter).not.toHaveBeenCalled();
      expect(netbird.updateRouter).toHaveBeenCalledExactlyOnceWith('net-1', 'router-legacy', 'g-zone');
      expect(ledger.store.get('router')).toBe('router-legacy');
    });

    it('treats a retired object NetBird no longer has as deleted', async () => {
      netbird.deletePolicy.mockRejectedValue(new NotFoundException('gone'));
      netbird.deleteGroup.mockRejectedValue(new NotFoundException('gone'));
      const ledger = makeLedger({ ...CONVERGED, ...LEGACY_ROWS });
      const service = build(netbird, makeState(), ledger);

      const result = await service.reconcileZone(ZONE.id);

      expect(Object.fromEntries(ledger.store)).toEqual(CONVERGED);
      expect(result.deletedKinds).toEqual(['policyBridgeHosts', 'policyHydraAdmins', 'bridgeGroup', 'hostsGroup']);
    });

    it('keeps the row of a retired object NetBird refuses to delete and goes on with the rest', async () => {
      netbird.deleteGroup.mockImplementation(async (id: string) => {
        if (id === 'g-legacy-hosts') throw new Error('group is linked to a policy');
      });
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const ledger = makeLedger({ ...CONVERGED, ...LEGACY_ROWS });
      const service = build(netbird, makeState(), ledger);

      const result = await service.reconcileZone(ZONE.id);

      expect(ledger.store.get('hostsGroup')).toBe('g-legacy-hosts');
      expect(ledger.store.has('bridgeGroup')).toBe(false);
      expect(result.deletedKinds).toEqual(['policyBridgeHosts', 'policyHydraAdmins', 'bridgeGroup']);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('hostsGroup'));
    });

    it('drops a retired row that names a group the zone still uses, and never deletes or strips that group', async () => {
      const ledger = makeLedger({ ...CONVERGED, bridgeGroup: 'grp-bridges', hostsGroup: 'g-zone' });
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      netbird.listNetworkResources.mockResolvedValue([
        liveResource('res-1', '10.0.0.0/24', 'a1b2c3-mgmt-10.0.0.0/24', ['g-zone', 'grp-bridges']),
      ]);
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const service = build(netbird, makeState(), ledger, resources);

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.deleteGroup).not.toHaveBeenCalled();
      expect(netbird.updateNetworkResource).not.toHaveBeenCalled();
      expect(Object.fromEntries(ledger.store)).toEqual(CONVERGED);
      expect(result.deletedKinds).toEqual([]);
    });

    it('never adopts a router on the shared `Brokkr Bridges` group through a retired row that names it', async () => {
      const ledger = makeLedger({ zoneGroup: 'g-zone', network: 'net-1', bridgeGroup: 'grp-bridges' });
      netbird.listRouters.mockResolvedValue([{ id: 'router-shared', peer_groups: ['grp-bridges'] }]);
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const service = build(netbird, makeState(), ledger);

      await service.reconcileZone(ZONE.id);

      expect(netbird.updateRouter).not.toHaveBeenCalled();
      expect(netbird.createRouter).toHaveBeenCalledExactlyOnceWith('net-1', 'g-zone');
      expect(ledger.store.get('router')).toBe('router-1');
    });

    it('leaves a bridgeRole row alone on reconcile and on teardown', async () => {
      const ledger = makeLedger({ ...CONVERGED, bridgeRole: 'a1b2c3' });
      const service = build(netbird, makeState(), ledger);

      const reconciled = await service.reconcileZone(ZONE.id);
      const tornDown = await service.teardownZone(ZONE.id);

      expect(ledger.delete).not.toHaveBeenCalledWith(ZONE.id, 'bridgeRole');
      expect(Object.fromEntries(ledger.store)).toEqual({ bridgeRole: 'a1b2c3' });
      expect([...reconciled.createdKinds, ...reconciled.updatedKinds, ...reconciled.deletedKinds]).not.toContain(
        'bridgeRole',
      );
      expect(tornDown.deletedKinds).not.toContain('bridgeRole');
    });
  });

  describe('shared groups', () => {
    it('takes every listed support group as a source and skips a name NetBird does not have', async () => {
      netbird.listGroups.mockResolvedValue([...SHARED_GROUPS, { id: 'grp-support-people', name: 'support' }]);
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const service = build(netbird, makeState(), makeLedger(), undefined, {
        ...CONFIG,
        sharedGroupSupport: 'Support Agents, support, absent, support',
      });

      await service.reconcileZone(ZONE.id);

      expect(netbird.createPolicy.mock.calls[0]?.[0].rules[0]?.sources).toEqual(['grp-support', 'grp-support-people']);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('absent'));
    });

    it('takes no source from the policies into the shared `Brokkr Bridges` group', async () => {
      netbird.listGroups.mockResolvedValue([...SHARED_GROUPS, { id: 'grp-platform', name: 'platform', issued: 'jwt' }]);
      netbird.listPolicies.mockResolvedValue([
        {
          id: 'pol-platform',
          name: 'platform -> Brokkr Bridges',
          enabled: true,
          rules: [{ ...RULE, sources: ['grp-platform'], destinations: ['grp-bridges'] }],
        },
      ]);
      const service = build(netbird, makeState(), makeLedger());

      await service.reconcileZone(ZONE.id);

      expect(netbird.createPolicy.mock.calls[0]?.[0].rules[0]?.sources).toEqual(['grp-support']);
      expect(netbird.createNetworkResource.mock.calls[0]?.[3]).toEqual([NEW_ZONE_GROUP]);
    });

    it('takes a group that left the list out of the sources of a live support policy', async () => {
      netbird.listGroups.mockResolvedValue([
        ...SHARED_GROUPS,
        { id: 'grp-support-people', name: 'support' },
        { id: 'g-zone', name: ZONE_NAME, peers: null },
      ]);
      netbird.listNetworks.mockResolvedValue([{ id: 'net-1', name: ZONE_NAME }]);
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-zone'] }]);
      netbird.listPolicies.mockResolvedValue([
        supportPolicy('pol-2', ['g-zone'], ['grp-support', 'grp-support-people']),
      ]);
      netbird.listNetworkResources.mockResolvedValue([liveResource('res-1', '10.0.0.0/24', 'a1b2c3-mgmt-10.0.0.0/24')]);
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources, {
        ...CONFIG,
        sharedGroupSupport: 'support',
      });

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.updatePolicy).toHaveBeenCalledExactlyOnceWith(
        'pol-2',
        expect.objectContaining({
          rules: [expect.objectContaining({ sources: ['grp-support-people'], destinations: ['g-zone'] })],
        }),
      );
      expect(result.updatedKinds).toEqual(['policySupport']);
    });

    it('throws and creates nothing when no listed support group exists', async () => {
      netbird.listGroups.mockResolvedValue(SHARED_GROUPS.filter((g) => g.name !== 'Support Agents'));
      const service = build(netbird, makeState(), makeLedger());

      await expect(service.reconcileZone(ZONE.id)).rejects.toThrow('No shared NetBird support group found');
      for (const write of writes(netbird)) expect(write).not.toHaveBeenCalled();
    });

    it('throws and creates nothing when the shared `Brokkr Bridges` group is missing from NetBird', async () => {
      netbird.listGroups.mockResolvedValue([{ id: 'grp-support', name: 'Support Agents' }]);
      const service = build(netbird, makeState(), makeLedger());

      await expect(service.reconcileZone(ZONE.id)).rejects.toThrow("Shared NetBird group 'Brokkr Bridges' not found");
      expect(netbird.createGroup).not.toHaveBeenCalled();
    });

    it('never creates, renames or deletes a shared group', async () => {
      const service = build(netbird, makeState(), makeLedger());

      await service.reconcileZone(ZONE.id);

      for (const call of netbird.createGroup.mock.calls) {
        expect(SHARED_GROUPS.map((g) => g.name)).not.toContain(call[0]);
      }
      expect(netbird.updateGroup).not.toHaveBeenCalled();
      expect(netbird.deleteGroup).not.toHaveBeenCalled();
    });
  });

  describe('a converged zone', () => {
    function convergedAccount() {
      netbird.listGroups.mockResolvedValue([...SHARED_GROUPS, { id: 'g-zone', name: ZONE_NAME, peers: null }]);
      netbird.listNetworks.mockResolvedValue([{ id: 'net-1', name: ZONE_NAME }]);
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-zone'] }]);
      netbird.listPolicies.mockResolvedValue([supportPolicy('pol-2', ['g-zone'])]);
      netbird.listNetworkResources.mockResolvedValue([liveResource('res-1', '10.0.0.0/24', 'a1b2c3-mgmt-10.0.0.0/24')]);
    }

    it('makes no write', async () => {
      convergedAccount();
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      const result = await service.reconcileZone(ZONE.id);

      for (const write of writes(netbird)) expect(write).not.toHaveBeenCalled();
      expect(result).toEqual({
        zoneId: ZONE.id,
        createdKinds: [],
        updatedKinds: [],
        deletedKinds: [],
        tornDown: false,
      });
    });

    it('renames the zone group and the network after a zone rename, keeping peers and resources', async () => {
      convergedAccount();
      const staleZoneGroup = {
        id: 'g-zone',
        name: 'Brokkr Zone (a1b2c3) - old-name',
        peers: [{ id: 'peer-1' }, 'peer-2'],
        resources: [{ id: 'res-1', type: 'subnet' }],
      };
      netbird.listGroups.mockResolvedValue([...SHARED_GROUPS, staleZoneGroup]);
      netbird.listNetworks.mockResolvedValue([{ id: 'net-1', name: 'Brokkr Zone (a1b2c3) - old-name' }]);
      const fresh = { ...staleZoneGroup, peers: [{ id: 'peer-1' }, 'peer-2', 'peer-3'] };
      netbird.getGroup.mockResolvedValue(fresh);
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.getGroup).toHaveBeenCalledExactlyOnceWith('g-zone');
      expect(netbird.updateGroup).toHaveBeenCalledExactlyOnceWith(fresh, ZONE_NAME, ['peer-1', 'peer-2', 'peer-3']);
      expect(netbird.updateNetwork).toHaveBeenCalledExactlyOnceWith('net-1', ZONE_NAME);
      expect(result.updatedKinds).toEqual(['zoneGroup', 'network']);
    });

    it('rewrites a support policy that was edited in NetBird', async () => {
      convergedAccount();
      netbird.listPolicies.mockResolvedValue([supportPolicy('pol-2', ['g-zone', 'g-other'], ['grp-support', 'grp-x'])]);
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.updatePolicy).toHaveBeenCalledExactlyOnceWith(
        'pol-2',
        expect.objectContaining({
          name: ZONE_NAME,
          rules: [expect.objectContaining({ sources: ['grp-support'], destinations: ['g-zone'] })],
        }),
      );
      expect(result.updatedKinds).toEqual(['policySupport']);
      expect(netbird.getPolicy).toHaveBeenCalledExactlyOnceWith('pol-2');
    });

    it('fails the zone when NetBird saves the rewritten policy without the zone group', async () => {
      convergedAccount();
      netbird.listPolicies.mockResolvedValue([supportPolicy('pol-2', ['g-other'])]);
      netbird.getPolicy.mockResolvedValue(supportPolicy('pol-2', []));
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      await expect(service.reconcileZone(ZONE.id)).rejects.toThrow(
        `NetBird saved policy ${ZONE_NAME} (pol-2) without the groups g-zone, which it does not have`,
      );
      expect(netbird.updatePolicy).toHaveBeenCalledOnce();
    });

    it('fails the zone and keeps the ledger row when NetBird creates the policy without a support source', async () => {
      convergedAccount();
      netbird.listPolicies.mockResolvedValue([]);
      netbird.getPolicy.mockImplementation(async (id: string) => supportPolicy(id, ['g-zone'], []));
      const ledger = makeLedger({ zoneGroup: 'g-zone', network: 'net-1', router: 'router-1' });
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), ledger, resources);

      await expect(service.reconcileZone(ZONE.id)).rejects.toThrow('without the groups grp-support');
      expect(ledger.store.get('policySupport')).toBe(`pol-${ZONE_NAME}`);
    });

    it('fails the pass of every zone on that zone only', async () => {
      convergedAccount();
      netbird.listPolicies.mockResolvedValue([supportPolicy('pol-2', ['g-other'])]);
      netbird.getPolicy.mockResolvedValue(supportPolicy('pol-2', ['g-zone'], []));
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      const result = await service.reconcileAll();

      expect(result.errors).toEqual([
        {
          zoneId: ZONE.id,
          message: `NetBird saved policy ${ZONE_NAME} (pol-2) without the groups grp-support, which it does not have`,
        },
      ]);
    });

    it('repoints a ledgered router whose peer group is not the zone group', async () => {
      convergedAccount();
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-elsewhere'] }]);
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.updateRouter).toHaveBeenCalledExactlyOnceWith('net-1', 'router-1', 'g-zone');
      expect(result.updatedKinds).toEqual(['router']);
    });

    it.each([
      ['masquerade true', { masquerade: true }],
      ['no masquerade field', {}],
    ])('leaves a ledgered router with %s alone under the default setting', async (_name, flag) => {
      convergedAccount();
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-zone'], ...flag }]);
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.updateRouter).not.toHaveBeenCalled();
      expect(result.updatedKinds).toEqual([]);
    });

    it('sets a ledgered router that masquerades to the configured false', async () => {
      convergedAccount();
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-zone'], masquerade: true }]);
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources, {
        ...CONFIG,
        routerMasquerade: false,
      });

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.updateRouter).toHaveBeenCalledExactlyOnceWith('net-1', 'router-1', 'g-zone');
      expect(result.updatedKinds).toEqual(['router']);
    });

    it('treats a ledgered router with no masquerade field as masquerading when the setting is false', async () => {
      convergedAccount();
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources, {
        ...CONFIG,
        routerMasquerade: false,
      });

      await service.reconcileZone(ZONE.id);

      expect(netbird.updateRouter).toHaveBeenCalledExactlyOnceWith('net-1', 'router-1', 'g-zone');
    });

    it('sets a ledgered router that was switched off by hand back to true under the default', async () => {
      convergedAccount();
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-zone'], masquerade: false }]);
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.updateRouter).toHaveBeenCalledExactlyOnceWith('net-1', 'router-1', 'g-zone');
      expect(result.updatedKinds).toEqual(['router']);
    });

    it('logs the masquerade change of a router in apply mode', async () => {
      const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      convergedAccount();
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-zone'], masquerade: false }]);
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      await service.reconcileZone(ZONE.id);

      expect(log).toHaveBeenCalledWith(`Set masquerade of router router-1 of zone ${ZONE.id} to true`);
    });

    it('logs no masquerade change when the router already has the setting', async () => {
      const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      convergedAccount();
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-zone'], masquerade: true }]);
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      await service.reconcileZone(ZONE.id);

      expect(log).not.toHaveBeenCalled();
    });

    it('logs the masquerade change of a ledgered router whose peer groups also differ', async () => {
      const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      convergedAccount();
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-elsewhere'], masquerade: false }]);
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      await service.reconcileZone(ZONE.id);

      expect(netbird.updateRouter).toHaveBeenCalledExactlyOnceWith('net-1', 'router-1', 'g-zone');
      expect(log).toHaveBeenCalledWith(`Set masquerade of router router-1 of zone ${ZONE.id} to true`);
    });

    it('logs the masquerade change of a router adopted from the retired zone controller group', async () => {
      const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const ledger = makeLedger({ zoneGroup: 'g-zone', network: 'net-1', bridgeGroup: 'g-legacy-bridge' });
      netbird.listRouters.mockResolvedValue([
        { id: 'router-legacy', peer_groups: ['g-legacy-bridge'], masquerade: false },
      ]);
      const service = build(netbird, makeState(), ledger);

      await service.reconcileZone(ZONE.id);

      expect(netbird.updateRouter).toHaveBeenCalledExactlyOnceWith('net-1', 'router-legacy', 'g-zone');
      expect(log).toHaveBeenCalledWith(`Set masquerade of router router-legacy of zone ${ZONE.id} to true`);
    });

    it('logs no masquerade change when only the peer group of a ledgered router differs', async () => {
      const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      convergedAccount();
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-elsewhere'] }]);
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      await service.reconcileZone(ZONE.id);

      expect(netbird.updateRouter).toHaveBeenCalledExactlyOnceWith('net-1', 'router-1', 'g-zone');
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Set masquerade'));
    });

    it('logs no masquerade change when a router adopted from the retired zone controller group has the setting', async () => {
      const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const ledger = makeLedger({ zoneGroup: 'g-zone', network: 'net-1', bridgeGroup: 'g-legacy-bridge' });
      netbird.listRouters.mockResolvedValue([
        { id: 'router-legacy', peer_groups: ['g-legacy-bridge'], masquerade: true },
      ]);
      const service = build(netbird, makeState(), ledger);

      await service.reconcileZone(ZONE.id);

      expect(netbird.updateRouter).toHaveBeenCalledExactlyOnceWith('net-1', 'router-legacy', 'g-zone');
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Set masquerade'));
    });

    it('logs no masquerade change when the write of the router fails', async () => {
      const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      convergedAccount();
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-zone'], masquerade: false }]);
      netbird.updateRouter.mockRejectedValue(new Error('NetBird refused the write'));
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      await expect(service.reconcileZone(ZONE.id)).rejects.toThrow('NetBird refused the write');

      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Set masquerade'));
    });

    it('logs no masquerade change when the plan route runs in apply mode', async () => {
      const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      convergedAccount();
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-zone'], masquerade: false }]);
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      const result = await service.planZone(ZONE.id);

      expect(result.plan).toContainEqual({ op: 'update', target: 'router', id: 'router-1' });
      expect(netbird.updateRouter).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    });

    it('makes no write when a ledgered router already has the configured false', async () => {
      convergedAccount();
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-zone'], masquerade: false }]);
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources, {
        ...CONFIG,
        routerMasquerade: false,
      });

      await service.reconcileZone(ZONE.id);

      expect(netbird.updateRouter).not.toHaveBeenCalled();
    });
  });

  describe('zone controller peers from heartbeats', () => {
    const PEERS = [
      { id: 'peer-a', hostname: 'bridge-a', ip: '100.64.0.5' },
      { id: 'peer-b', hostname: 'bridge-b', ip: '100.64.0.6' },
      { id: 'peer-laptop', hostname: 'laptop', ip: '100.64.0.9' },
    ];
    const ZONE_RESOURCES = [{ id: 'res-1', type: 'subnet' }];

    interface PeerAccount {
      zone?: string[];
      zctrls?: string[];
      fresh?: Record<string, string[]>;
      others?: Array<{ id: string; name: string; peers: string[] }>;
    }

    function peerAccount(account: PeerAccount = {}) {
      const zoneGroup = { id: 'g-zone', name: ZONE_NAME, peers: account.zone ?? [], resources: ZONE_RESOURCES };
      const zctrlGroup = { id: 'grp-bridges', name: 'Brokkr Bridges', peers: account.zctrls ?? [], resources: [] };
      netbird.listGroups.mockResolvedValue([
        zctrlGroup,
        { id: 'grp-support', name: 'Support Agents' },
        zoneGroup,
        ...(account.others ?? []),
      ]);
      netbird.listNetworks.mockResolvedValue([{ id: 'net-1', name: ZONE_NAME }]);
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-zone'] }]);
      netbird.listPolicies.mockResolvedValue([supportPolicy('pol-2', ['g-zone'])]);
      netbird.listNetworkResources.mockResolvedValue([liveResource('res-1', '10.0.0.0/24', 'a1b2c3-mgmt-10.0.0.0/24')]);
      netbird.listPeers.mockResolvedValue(PEERS);
      netbird.getGroup.mockImplementation(async (id: string) => {
        const group = id === 'g-zone' ? zoneGroup : zctrlGroup;
        return { ...group, peers: account.fresh?.[id] ?? group.peers };
      });
    }

    function service(zctrls: BridgeIdentity[], ledger = makeLedger(CONVERGED)) {
      return build(
        netbird,
        makeState({ zctrls }),
        ledger,
        makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]),
      );
    }

    it('adds the peer a heartbeat names by overlay ip to the zone group and the shared group of zone controllers', async () => {
      peerAccount();

      const result = await service([{ instanceId: 'bridge-x', netbirdIp: '100.64.0.5', inMaintenance: false }]).reconcileZone(ZONE.id);

      expect(netbird.updateGroup.mock.calls).toEqual([
        [expect.objectContaining({ id: 'g-zone', resources: ZONE_RESOURCES }), ZONE_NAME, ['peer-a']],
        [expect.objectContaining({ id: 'grp-bridges' }), 'Brokkr Bridges', ['peer-a']],
      ]);
      expect(result).toEqual({
        zoneId: ZONE.id,
        createdKinds: [],
        updatedKinds: ['zoneGroup', 'bridgeGroup'],
        deletedKinds: [],
        tornDown: false,
      });
    });

    it('takes a zone controller in maintenance out of the zone group and keeps it in the shared group', async () => {
      peerAccount({ zone: ['peer-a', 'peer-b'], zctrls: ['peer-b'] });

      const result = await service([
        { instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: true },
        { instanceId: 'bridge-b', netbirdIp: '100.64.0.6', inMaintenance: false },
      ]).reconcileZone(ZONE.id);

      expect(netbird.updateGroup.mock.calls).toEqual([
        [expect.objectContaining({ id: 'g-zone', resources: ZONE_RESOURCES }), ZONE_NAME, ['peer-b']],
        [expect.objectContaining({ id: 'grp-bridges' }), 'Brokkr Bridges', ['peer-a', 'peer-b']],
      ]);
      expect(result.updatedKinds).toEqual(['zoneGroup', 'bridgeGroup']);
    });

    it('keeps a zone controller in maintenance in the zone group when it is the only routing peer of the zone', async () => {
      peerAccount({ zone: ['peer-a'], zctrls: ['peer-a'] });

      const result = await service([
        { instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: true },
      ]).reconcileZone(ZONE.id);

      expect(netbird.updateGroup).not.toHaveBeenCalled();
      expect(result.updatedKinds).toEqual([]);
    });

    it('puts a zone controller back in the zone group once its maintenance window closes', async () => {
      peerAccount({ zone: ['peer-b'], zctrls: ['peer-a', 'peer-b'] });

      await service([
        { instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: false },
        { instanceId: 'bridge-b', netbirdIp: '100.64.0.6', inMaintenance: false },
      ]).reconcileZone(ZONE.id);

      expect(netbird.updateGroup.mock.calls).toEqual([
        [expect.objectContaining({ id: 'g-zone' }), ZONE_NAME, ['peer-a', 'peer-b']],
      ]);
    });

    it('never matches a peer by hostname, even for a heartbeat that carries no ip', async () => {
      peerAccount();
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const result = await service([
        { instanceId: 'bridge-b', netbirdIp: '100.64.0.99', inMaintenance: false },
        { instanceId: 'bridge-a', netbirdIp: null, inMaintenance: false },
      ]).reconcileZone(ZONE.id);

      expect(netbird.updateGroup).not.toHaveBeenCalled();
      expect(result.updatedKinds).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('bridge-a'));
    });

    it('warns about a zone controller whose overlay address matches no NetBird peer, and names only that one', async () => {
      peerAccount();
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      await service([
        { instanceId: 'bridge-x', netbirdIp: '100.64.0.5', inMaintenance: false },
        { instanceId: 'bridge-b', netbirdIp: '100.64.0.99', inMaintenance: false },
      ]).reconcileZone(ZONE.id);

      expect(warn).toHaveBeenCalledWith(
        `Matched no NetBird peer for the wt0 address of the zone controllers of zone ${ZONE.id}: bridge-b (100.64.0.99)`,
      );
      expect(netbird.updateGroup).toHaveBeenCalledWith(expect.objectContaining({ id: 'g-zone' }), ZONE_NAME, [
        'peer-a',
      ]);
    });

    it('never adds a peer of a JIT group, by hostname or by the address a heartbeat names', async () => {
      peerAccount({
        others: [{ id: 'g-jit', name: 'Brokkr JIT (ffffff) - zone-f - a@b.c - x1', peers: ['peer-jit'] }],
      });
      netbird.listPeers.mockResolvedValue([...PEERS, { id: 'peer-jit', hostname: 'bridge-c', ip: '100.64.0.7' }]);
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const result = await service([
        { instanceId: 'bridge-c', netbirdIp: null, inMaintenance: false },
        { instanceId: 'bridge-d', netbirdIp: '100.64.0.7', inMaintenance: false },
      ]).reconcileZone(ZONE.id);

      expect(netbird.updateGroup).not.toHaveBeenCalled();
      expect(result.updatedKinds).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('peer-jit (100.64.0.7) in Brokkr JIT (ffffff)'));
    });

    it('gives each of two zones whose zone controllers share a hostname its own peer, by address', async () => {
      netbird.listPeers.mockResolvedValue([
        { id: 'peer-1a', hostname: 'bridge-1', ip: '100.64.0.11' },
        { id: 'peer-1b', hostname: 'bridge-1', ip: '100.64.0.12' },
      ]);
      const zoneB = { ...ZONE, id: '22222222-2222-2222-2222-222222222222', uuidSuffix: 'b2b2b2', name: 'zone-b' };
      const state = makeState({ zones: [ZONE, zoneB] });
      const addresses = new Map([
        [ZONE.id, '100.64.0.11'],
        [zoneB.id, '100.64.0.12'],
      ]);
      state.getZoneZctrlIdentities.mockImplementation(async (zoneId: string) => [
        { instanceId: 'bridge-1', netbirdIp: addresses.get(zoneId) ?? null, inMaintenance: false },
      ]);

      await build(netbird, state, makeZoneLedger()).reconcileAll();

      expect(
        netbird.updateGroup.mock.calls
          .filter((call) => call[0].id !== 'grp-bridges')
          .map((call) => [call[0].id, call[2]]),
      ).toEqual([
        [NEW_ZONE_GROUP, ['peer-1a']],
        ['new-Brokkr Zone (b2b2b2) - zone-b', ['peer-1b']],
      ]);
    });

    it('keeps a peer that joins either group between the context read and the PUT', async () => {
      peerAccount({
        zone: ['peer-old'],
        zctrls: ['peer-old'],
        fresh: { 'g-zone': ['peer-old', 'peer-mid'], 'grp-bridges': ['peer-old', 'peer-mid'] },
      });

      await service([{ instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: false }]).reconcileZone(ZONE.id);

      expect(netbird.getGroup.mock.calls).toEqual([['g-zone'], ['grp-bridges']]);
      expect(netbird.updateGroup.mock.calls.map((call) => call[2])).toEqual([
        ['peer-a', 'peer-mid', 'peer-old'],
        ['peer-a', 'peer-mid', 'peer-old'],
      ]);
    });

    it('never removes a peer from the zone group or the shared group of zone controllers', async () => {
      peerAccount({ zone: ['peer-laptop', 'peer-z'], zctrls: ['peer-b', 'peer-x'] });

      await service([{ instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: false }]).reconcileZone(ZONE.id);

      expect(netbird.updateGroup.mock.calls.map((call) => call[2])).toEqual([
        ['peer-a', 'peer-laptop', 'peer-z'],
        ['peer-a', 'peer-b', 'peer-x'],
      ]);
      expect(netbird.deleteGroup).not.toHaveBeenCalled();
    });

    it('writes nothing when every matched peer is already a member', async () => {
      peerAccount({ zone: ['peer-a'], zctrls: ['peer-a'] });

      const result = await service([{ instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: false }]).reconcileZone(ZONE.id);

      expect(netbird.getGroup).not.toHaveBeenCalled();
      for (const write of writes(netbird)) expect(write).not.toHaveBeenCalled();
      expect(result.updatedKinds).toEqual([]);
    });

    it('sends no PUT when the fresh read already holds the matched peer', async () => {
      peerAccount({ fresh: { 'g-zone': ['peer-a'], 'grp-bridges': ['peer-a'] } });

      const result = await service([{ instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: false }]).reconcileZone(ZONE.id);

      expect(netbird.getGroup).toHaveBeenCalledTimes(2);
      expect(netbird.updateGroup).not.toHaveBeenCalled();
      expect(result.updatedKinds).toEqual([]);
    });

    const ZONE_F = { ...ZONE, id: '66666666-6666-4666-8666-666666666666', uuidSuffix: 'ffffff', name: 'zone-f' };

    function zoneLedger(rows: Record<string, Record<string, string>>) {
      const ledger = makeZoneLedger();
      for (const [zoneId, kinds] of Object.entries(rows)) {
        for (const [kind, externalId] of Object.entries(kinds)) ledger.store.set(`${zoneId}/${kind}`, externalId);
      }
      return ledger;
    }

    function zoneService(state: ReturnType<typeof makeState>, ledger: ReturnType<typeof makeLedger>) {
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const listed = resources.listByZone.getMockImplementation()!;
      resources.listByZone.mockImplementation(async (zoneId: string) => (zoneId === ZONE.id ? listed(zoneId) : []));
      return build(netbird, state, ledger, resources);
    }

    const ZCTRL_A = [{ instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: false }];

    it('never adds a peer the ledgered group of another active zone holds, whatever its name, and logs it', async () => {
      peerAccount({ others: [{ id: 'g-zone-f', name: 'renamed by hand', peers: ['peer-a'] }] });
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const ledger = zoneLedger({ [ZONE.id]: CONVERGED, [ZONE_F.id]: { zoneGroup: 'g-zone-f' } });

      const result = await zoneService(makeState({ zones: [ZONE, ZONE_F], zctrls: ZCTRL_A }), ledger).reconcileZone(
        ZONE.id,
      );

      expect(netbird.updateGroup).not.toHaveBeenCalled();
      expect(result.updatedKinds).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('peer-a (100.64.0.5) in renamed by hand [g-zone-f]'));
    });

    it('keeps a zone controller in maintenance in the zone group when the group of another active zone holds the one in service', async () => {
      peerAccount({
        zone: ['peer-a'],
        zctrls: ['peer-a'],
        others: [{ id: 'g-zone-f', name: 'renamed by hand', peers: ['peer-b'] }],
      });
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const ledger = zoneLedger({ [ZONE.id]: CONVERGED, [ZONE_F.id]: { zoneGroup: 'g-zone-f' } });
      const zctrls = [
        { instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: true },
        { instanceId: 'bridge-b', netbirdIp: '100.64.0.6', inMaintenance: false },
      ];

      const result = await zoneService(makeState({ zones: [ZONE, ZONE_F], zctrls }), ledger).reconcileZone(ZONE.id);

      expect(netbird.updateGroup).not.toHaveBeenCalled();
      expect(result.updatedKinds).toEqual([]);
    });

    it('never adds a peer the group named for an active zone with no zone group row holds', async () => {
      peerAccount({ others: [{ id: 'g-zone-f', name: 'Brokkr Zone (ffffff) - zone-f', peers: ['peer-a'] }] });
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const ledger = zoneLedger({ [ZONE.id]: CONVERGED });

      const result = await zoneService(makeState({ zones: [ZONE, ZONE_F], zctrls: ZCTRL_A }), ledger).reconcileZone(
        ZONE.id,
      );

      expect(netbird.updateGroup).not.toHaveBeenCalled();
      expect(result.updatedKinds).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('peer-a (100.64.0.5) in Brokkr Zone (ffffff) - zone-f'));
    });

    it('adds a peer the group of a soft-deleted zone still holds', async () => {
      peerAccount({ others: [{ id: 'g-zone-d', name: 'Brokkr Zone (d4d4d4) - zone-d', peers: ['peer-a'] }] });
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const ledger = zoneLedger({ [ZONE.id]: CONVERGED, [DELETED_ZONE.id]: { zoneGroup: 'g-zone-d' } });
      const state = makeState({ deletedZones: [DELETED_ZONE], zctrls: ZCTRL_A });

      const result = await zoneService(state, ledger).reconcileZone(ZONE.id);

      expect(netbird.updateGroup.mock.calls.map((call) => [call[0].id, call[2]])).toEqual([
        ['g-zone', ['peer-a']],
        ['grp-bridges', ['peer-a']],
      ]);
      expect(result.updatedKinds).toEqual(['zoneGroup', 'bridgeGroup']);
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Skipped the zone controller peers'));
    });

    it('adds a zone controller moved from a soft-deleted zone in the pass whose sweep cannot delete the old group', async () => {
      peerAccount({ others: [{ id: 'g-zone-d', name: 'Brokkr Zone (d4d4d4) - zone-d', peers: ['peer-a'] }] });
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      netbird.deleteGroup.mockRejectedValue(new Error('group is linked to a setup key'));
      const ledger = zoneLedger({ [ZONE.id]: CONVERGED, [DELETED_ZONE.id]: { zoneGroup: 'g-zone-d' } });
      const state = makeState({ deletedZones: [DELETED_ZONE], zctrls: ZCTRL_A });

      const result = await zoneService(state, ledger).reconcileAll();

      expect(netbird.updateGroup.mock.calls.map((call) => [call[0].id, call[2]])).toEqual([
        ['g-zone', ['peer-a']],
        ['grp-bridges', ['peer-a']],
      ]);
      expect(netbird.deleteGroup.mock.calls).toEqual([['g-zone-d']]);
      expect(result.stuckZoneIds).toEqual([DELETED_ZONE.id]);
    });

    it('keeps the objects and the members of a zone with no heartbeat', async () => {
      peerAccount({ zone: ['peer-a'], zctrls: ['peer-a'] });
      const ledger = makeLedger(CONVERGED);

      const result = await service([], ledger).reconcileAll();

      for (const write of writes(netbird)) expect(write).not.toHaveBeenCalled();
      expect(result).toEqual({
        mode: 'apply',
        results: [{ zoneId: ZONE.id, createdKinds: [], updatedKinds: [], deletedKinds: [], tornDown: false }],
        errors: [],
        deferredZoneIds: [],
        stuckZoneIds: [],
        unknownZoneIds: [],
      });
      expect(Object.fromEntries(ledger.store)).toEqual(CONVERGED);
    });

    it('puts the matched peer on a zone group it creates before the router routes through it', async () => {
      netbird.listPeers.mockResolvedValue(PEERS);
      const reconciler = build(
        netbird,
        makeState({ zctrls: [{ instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: false }] }),
        makeLedger(),
      );

      const result = await reconciler.reconcileZone(ZONE.id);

      expect(netbird.updateGroup).toHaveBeenCalledWith(expect.objectContaining({ id: NEW_ZONE_GROUP }), ZONE_NAME, [
        'peer-a',
      ]);
      expect(netbird.updateGroup.mock.invocationCallOrder[0]!).toBeLessThan(
        netbird.createRouter.mock.invocationCallOrder[0]!,
      );
      expect(result.createdKinds).toContain('zoneGroup');
      expect(result.updatedKinds).toEqual(['bridgeGroup']);
    });

    it('reads the peers once per run and leaves a peer an earlier zone of the run took', async () => {
      netbird.listPeers.mockResolvedValue(PEERS);
      const zoneB = { ...ZONE, id: '22222222-2222-2222-2222-222222222222', uuidSuffix: 'b2b2b2', name: 'zone-b' };
      const reconciler = build(
        netbird,
        makeState({ zones: [ZONE, zoneB], zctrls: [{ instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: false }] }),
        makeZoneLedger(),
      );

      await reconciler.reconcileAll();

      expect(netbird.listPeers).toHaveBeenCalledOnce();
      expect(netbird.updateGroup.mock.calls.map((call) => [call[0].id, call[2]])).toEqual([
        [NEW_ZONE_GROUP, ['peer-a']],
        ['grp-bridges', ['peer-a']],
      ]);
    });

    it('plans the member writes and sends none', async () => {
      peerAccount();

      const result = await service([{ instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: false }]).planZone(ZONE.id);

      expect(result.plan).toEqual([
        { op: 'update', target: 'group', name: ZONE_NAME, id: 'g-zone' },
        { op: 'update', target: 'group', name: 'Brokkr Bridges', id: 'grp-bridges' },
      ]);
      for (const write of writes(netbird)) expect(write).not.toHaveBeenCalled();
    });
  });

  describe('adoption with no ledger row', () => {
    it('adopts a router on the zone group without a write when its flag matches the setting', async () => {
      netbird.listGroups.mockResolvedValue([...SHARED_GROUPS, { id: 'g-zone-live', name: ZONE_NAME, peers: null }]);
      netbird.listNetworks.mockResolvedValue([{ id: 'net-live', name: ZONE_NAME }]);
      netbird.listRouters.mockResolvedValue([{ id: 'router-live', peer_groups: ['g-zone-live'], masquerade: true }]);
      const ledger = makeLedger();
      const service = build(netbird, makeState(), ledger);

      await service.reconcileZone(ZONE.id);

      expect(netbird.updateRouter).not.toHaveBeenCalled();
      expect(ledger.store.get('router')).toBe('router-live');
    });

    it('records an adopted router on the zone group and sets its flag when it differs from the setting', async () => {
      netbird.listGroups.mockResolvedValue([...SHARED_GROUPS, { id: 'g-zone-live', name: ZONE_NAME, peers: null }]);
      netbird.listNetworks.mockResolvedValue([{ id: 'net-live', name: ZONE_NAME }]);
      netbird.listRouters.mockResolvedValue([{ id: 'router-live', peer_groups: ['g-zone-live'], masquerade: true }]);
      const ledger = makeLedger();
      const service = build(netbird, makeState(), ledger, makeNetworkResources(), {
        ...CONFIG,
        routerMasquerade: false,
      });

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.createRouter).not.toHaveBeenCalled();
      expect(netbird.updateRouter).toHaveBeenCalledExactlyOnceWith('net-live', 'router-live', 'g-zone-live');
      expect(ledger.store.get('router')).toBe('router-live');
      expect(result.updatedKinds.filter((kind) => kind === 'router')).toEqual(['router']);
    });

    it('adopts a zone group, network, router and support policy that exist under the expected names', async () => {
      netbird.listGroups.mockResolvedValue([...SHARED_GROUPS, { id: 'g-zone-live', name: ZONE_NAME, peers: null }]);
      netbird.listNetworks.mockResolvedValue([{ id: 'net-live', name: ZONE_NAME }]);
      netbird.listRouters.mockResolvedValue([{ id: 'router-live', peer_groups: ['g-zone-live'] }]);
      netbird.listPolicies.mockResolvedValue([supportPolicy('pol-live', ['g-zone-live', 'g-stale'])]);
      const ledger = makeLedger();
      const service = build(netbird, makeState(), ledger);

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.createGroup).not.toHaveBeenCalled();
      expect(netbird.createNetwork).not.toHaveBeenCalled();
      expect(netbird.listRouters).toHaveBeenCalledWith('net-live');
      expect(netbird.createRouter).not.toHaveBeenCalled();
      expect(netbird.createPolicy).not.toHaveBeenCalled();
      expect(netbird.updatePolicy).toHaveBeenCalledExactlyOnceWith(
        'pol-live',
        expect.objectContaining({ rules: [expect.objectContaining({ destinations: ['g-zone-live'] })] }),
      );
      expect(Object.fromEntries(ledger.store)).toEqual({
        zoneGroup: 'g-zone-live',
        network: 'net-live',
        router: 'router-live',
        policySupport: 'pol-live',
      });
      expect(result.updatedKinds).toEqual(['zoneGroup', 'network', 'router', 'policySupport']);
      expect(result.createdKinds).toEqual(['networkResource']);
    });

    it('creates a router when no live router routes through the zone group', async () => {
      netbird.listGroups.mockResolvedValue([...SHARED_GROUPS, { id: 'g-zone-live', name: ZONE_NAME, peers: null }]);
      netbird.listNetworks.mockResolvedValue([{ id: 'net-live', name: ZONE_NAME }]);
      netbird.listRouters.mockResolvedValue([{ id: 'router-other', peer_groups: ['g-other'] }]);
      const service = build(netbird, makeState(), makeLedger());

      await service.reconcileZone(ZONE.id);

      expect(netbird.updateRouter).not.toHaveBeenCalled();
      expect(netbird.createRouter).toHaveBeenCalledExactlyOnceWith('net-live', 'g-zone-live');
    });

    it('leaves no router ledger row when the repoint fails, so the next run retries it', async () => {
      const ledger = makeLedger({ zoneGroup: 'g-zone', network: 'net-1', bridgeGroup: 'g-legacy-bridge' });
      netbird.listRouters.mockResolvedValue([{ id: 'router-legacy', peer_groups: ['g-legacy-bridge'] }]);
      netbird.updateRouter.mockRejectedValue(new Error('netbird 502'));
      const service = build(netbird, makeState(), ledger);

      await expect(service.reconcileZone(ZONE.id)).rejects.toThrow('netbird 502');

      expect(ledger.store.has('router')).toBe(false);
      expect(ledger.store.get('bridgeGroup')).toBe('g-legacy-bridge');
    });
  });

  describe('network resources', () => {
    it('resumes creation after a partial failure without duplicating', async () => {
      const state = makeState({ management: ['10.0.0.0/24', '10.0.1.0/24', '10.0.2.0/24'] });
      const ledger = makeLedger();
      const resources = makeNetworkResources();
      netbird.createNetworkResource.mockImplementation(
        async (_networkId: string, _name: string, address: string, _groups: string[]) => {
          if (address === '10.0.1.0/24') throw new Error('boom');
          return { id: `res-${address}`, address };
        },
      );
      const service = build(netbird, state, ledger, resources);

      await expect(service.reconcileZone(ZONE.id)).rejects.toThrow('boom');
      expect([...resources.store.entries()]).toEqual([['10.0.0.0/24', 'res-10.0.0.0/24']]);

      netbird.createNetworkResource.mockImplementation(
        async (_networkId: string, _name: string, address: string, _groups: string[]) => ({
          id: `res-${address}`,
          address,
        }),
      );
      netbird.listNetworkResources.mockResolvedValue([
        liveResource('res-10.0.0.0/24', '10.0.0.0/24', 'a1b2c3-mgmt-10.0.0.0/24', [NEW_ZONE_GROUP]),
      ]);
      await build(netbird, state, ledger, resources).reconcileZone(ZONE.id);

      const created = netbird.createNetworkResource.mock.calls.map((call) => call[2]);
      expect(created.filter((address) => address === '10.0.0.0/24')).toHaveLength(1);
      expect([...resources.store.entries()]).toEqual([
        ['10.0.0.0/24', 'res-10.0.0.0/24'],
        ['10.0.1.0/24', 'res-10.0.1.0/24'],
        ['10.0.2.0/24', 'res-10.0.2.0/24'],
      ]);
    });

    it('removes a stale resource and clears its row', async () => {
      const resources = makeNetworkResources([
        { address: '10.0.0.0/24', externalId: 'res-keep' },
        { address: '192.168.0.0/24', externalId: 'res-stale' },
      ]);
      netbird.listNetworkResources.mockResolvedValue([
        liveResource('res-keep', '10.0.0.0/24', 'a1b2c3-mgmt-10.0.0.0/24'),
        liveResource('res-stale', '192.168.0.0/24', 'a1b2c3-common-192.168.0.0/24'),
      ]);
      const service = build(netbird, makeState({ zones: [VPC_ZONE] }), makeLedger(CONVERGED), resources);

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.createNetworkResource).not.toHaveBeenCalled();
      expect(netbird.deleteNetworkResource).toHaveBeenCalledExactlyOnceWith('net-1', 'res-stale');
      expect([...resources.store.entries()]).toEqual([['10.0.0.0/24', 'res-keep']]);
      expect(result.deletedKinds).toEqual(['networkResource']);
    });

    it('tolerates a 404 when it deletes a stale resource', async () => {
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-gone' }]);
      netbird.deleteNetworkResource.mockRejectedValue(new NotFoundException('NetBird resource not found'));
      const service = build(netbird, makeState({ management: [] }), makeLedger(CONVERGED), resources);

      const result = await service.reconcileZone(ZONE.id);

      expect(resources.store.size).toBe(0);
      expect(result.deletedKinds).toContain('networkResource');
    });

    it('adds the zone group to a resource and keeps every other live group', async () => {
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      netbird.listNetworkResources.mockResolvedValue([
        liveResource('res-1', '10.0.0.0/24', 'a1b2c3-mgmt-10.0.0.0/24', ['grp-ops', 'grp-support']),
      ]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.updateNetworkResource).toHaveBeenCalledExactlyOnceWith('net-1', 'res-1', {
        name: 'a1b2c3-mgmt-10.0.0.0/24',
        description: undefined,
        address: '10.0.0.0/24',
        enabled: true,
        groups: ['grp-ops', 'grp-support', 'g-zone'],
      });
      expect(result.updatedKinds).toEqual(['networkResource']);
    });

    it('leaves a resource alone when it already carries the zone group', async () => {
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      netbird.listNetworkResources.mockResolvedValue([
        liveResource('res-1', '10.0.0.0/24', 'a1b2c3-mgmt-10.0.0.0/24', ['grp-ops', 'g-zone']),
      ]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.updateNetworkResource).not.toHaveBeenCalled();
      expect(result.updatedKinds).not.toContain('networkResource');
    });

    it('adopts a live resource by address and renames it to the per-cidr name', async () => {
      const resources = makeNetworkResources();
      netbird.listNetworkResources.mockResolvedValue([liveResource('res-live', '10.0.0.0/24', 'hand made')]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.createNetworkResource).not.toHaveBeenCalled();
      expect(netbird.updateNetworkResource).toHaveBeenCalledExactlyOnceWith('net-1', 'res-live', {
        name: 'a1b2c3-mgmt-10.0.0.0/24',
        description: undefined,
        address: '10.0.0.0/24',
        enabled: true,
        groups: ['g-zone'],
      });
      expect(resources.store.get('10.0.0.0/24')).toBe('res-live');
      expect(result.updatedKinds).toContain('networkResource');
      expect(result.createdKinds).not.toContain('networkResource');
    });

    it('adopts a live resource by its per-cidr name when its address differs and heals the address', async () => {
      const resources = makeNetworkResources();
      netbird.listNetworkResources.mockResolvedValue([
        liveResource('res-new', '10.9.9.0/24', 'a1b2c3-mgmt-10.0.0.0/24'),
      ]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      await service.reconcileZone(ZONE.id);

      expect(netbird.createNetworkResource).not.toHaveBeenCalled();
      expect(netbird.updateNetworkResource).toHaveBeenCalledExactlyOnceWith(
        'net-1',
        'res-new',
        expect.objectContaining({ address: '10.0.0.0/24', groups: ['g-zone'] }),
      );
      expect(resources.store.get('10.0.0.0/24')).toBe('res-new');
    });

    it('adopts a live resource by the legacy name of its label and heals it', async () => {
      const resources = makeNetworkResources();
      netbird.listNetworkResources.mockResolvedValue([
        { ...liveResource('res-legacy', '10.9.9.0/24', '(a1b2c3) Management', []), enabled: false },
      ]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      await service.reconcileZone(ZONE.id);

      expect(netbird.createNetworkResource).not.toHaveBeenCalled();
      expect(netbird.updateNetworkResource).toHaveBeenCalledExactlyOnceWith('net-1', 'res-legacy', {
        name: 'a1b2c3-mgmt-10.0.0.0/24',
        description: undefined,
        address: '10.0.0.0/24',
        enabled: true,
        groups: ['g-zone'],
      });
      expect(resources.store.get('10.0.0.0/24')).toBe('res-legacy');
    });

    it('keeps the live description when it heals a resource', async () => {
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      netbird.listNetworkResources.mockResolvedValue([
        { ...liveResource('res-1', '10.0.0.0/24', '(a1b2c3) Management'), description: 'bmc subnet' },
      ]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      await service.reconcileZone(ZONE.id);

      expect(netbird.updateNetworkResource).toHaveBeenCalledExactlyOnceWith(
        'net-1',
        'res-1',
        expect.objectContaining({ name: 'a1b2c3-mgmt-10.0.0.0/24', description: 'bmc subnet' }),
      );
    });

    it('never adopts a live resource another row owns, and still deletes that row when stale', async () => {
      const resources = makeNetworkResources([{ address: '10.0.5.0/24', externalId: 'res-old' }]);
      netbird.listNetworkResources.mockResolvedValue([liveResource('res-old', '10.0.5.0/24', '(a1b2c3) Management')]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.createNetworkResource).toHaveBeenCalledExactlyOnceWith(
        'net-1',
        'a1b2c3-mgmt-10.0.0.0/24',
        '10.0.0.0/24',
        ['g-zone'],
      );
      expect(netbird.deleteNetworkResource).toHaveBeenCalledExactlyOnceWith('net-1', 'res-old');
      expect([...resources.store.entries()]).toEqual([['10.0.0.0/24', 'res-10.0.0.0/24']]);
      expect(result.createdKinds).toEqual(['networkResource']);
      expect(result.deletedKinds).toEqual(['networkResource']);
    });

    it('recreates a ledgered resource that is gone from NetBird', async () => {
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-gone' }]);
      const service = build(netbird, makeState(), makeLedger(CONVERGED), resources);

      const result = await service.reconcileZone(ZONE.id);

      expect(netbird.createNetworkResource).toHaveBeenCalledOnce();
      expect(resources.store.get('10.0.0.0/24')).toBe('res-10.0.0.0/24');
      expect(result.createdKinds).toEqual(['networkResource']);
    });

    it('names two prefixes of one label by their cidr so they never clash', async () => {
      const service = build(netbird, makeState({ management: ['10.0.0.0/24', '10.0.1.0/24'] }), makeLedger());

      await service.reconcileZone(ZONE.id);

      const names = netbird.createNetworkResource.mock.calls.map((call) => call[1]);
      expect(names).toEqual(['a1b2c3-mgmt-10.0.0.0/24', 'a1b2c3-mgmt-10.0.1.0/24']);
    });

    it("names every resource after the zone key, brokkr-app's label slug and the cidr", async () => {
      const state = makeState({
        zones: [VPC_ZONE],
        management: [
          { cidr: '10.0.0.0/24', label: 'BMC Management' },
          { cidr: '10.0.1.0/24', label: 'OOB Management' },
          { cidr: '10.0.2.0/24', label: 'Meters (PDUs, CDUs)' },
          { cidr: '10.0.4.0/22', label: 'In-Band Management' },
          { cidr: '10.0.8.0/24', label: 'Management' },
          { cidr: '10.0.9.0/24', label: 'Lab Gear (rack 7)' },
        ],
        vpc: ['192.168.0.0/24'],
      });
      const service = build(netbird, state, makeLedger());

      await service.reconcileZone(ZONE.id);

      expect(netbird.createNetworkResource.mock.calls.map((call) => call[1])).toEqual([
        'a1b2c3-bmc-10.0.0.0/24',
        'a1b2c3-oob-10.0.1.0/24',
        'a1b2c3-meters-10.0.2.0/24',
        'a1b2c3-inband-10.0.4.0/22',
        'a1b2c3-mgmt-10.0.8.0/24',
        'a1b2c3-lab-gear-rack-7-10.0.9.0/24',
        'a1b2c3-common-192.168.0.0/24',
      ]);
    });

    it("adopts a live resource that carries brokkr-app's legacy name for its label", async () => {
      const resources = makeNetworkResources();
      netbird.listNetworkResources.mockResolvedValue([
        liveResource('res-legacy', '10.9.9.0/24', '(a1b2c3) BMC Management', []),
      ]);
      const state = makeState({
        management: [
          { cidr: '10.0.0.0/24', label: 'BMC Management' },
          { cidr: '10.0.1.0/24', label: 'BMC Management' },
        ],
      });
      const service = build(netbird, state, makeLedger(CONVERGED), resources);

      await service.reconcileZone(ZONE.id);

      expect(netbird.updateNetworkResource).toHaveBeenCalledExactlyOnceWith('net-1', 'res-legacy', {
        name: 'a1b2c3-bmc-10.0.0.0/24',
        description: undefined,
        address: '10.0.0.0/24',
        enabled: true,
        groups: ['g-zone'],
      });
      expect(netbird.createNetworkResource).toHaveBeenCalledExactlyOnceWith(
        'net-1',
        'a1b2c3-bmc-10.0.1.0/24',
        '10.0.1.0/24',
        ['g-zone'],
      );
      expect(Object.fromEntries(resources.store)).toEqual({
        '10.0.0.0/24': 'res-legacy',
        '10.0.1.0/24': 'res-10.0.1.0/24',
      });
    });

    it.each([
      ['the per-cidr name of another prefix', 'a1b2c3-bmc-10.0.0.0/24'],
      ['the legacy name of its label', '(a1b2c3) BMC Management'],
    ])('never moves an unledgered live resource on a desired cidr by %s', async (_case, name) => {
      const resources = makeNetworkResources();
      netbird.listNetworkResources.mockResolvedValue([liveResource('res-live', '10.0.1.0/24', name)]);
      const state = makeState({
        management: [
          { cidr: '10.0.0.0/24', label: 'BMC Management' },
          { cidr: '10.0.1.0/24', label: 'BMC Management' },
        ],
      });
      const service = build(netbird, state, makeLedger(CONVERGED), resources);

      await service.reconcileZone(ZONE.id);

      expect(netbird.updateNetworkResource).toHaveBeenCalledExactlyOnceWith(
        'net-1',
        'res-live',
        expect.objectContaining({ name: 'a1b2c3-bmc-10.0.1.0/24', address: '10.0.1.0/24' }),
      );
      expect(netbird.createNetworkResource).toHaveBeenCalledExactlyOnceWith(
        'net-1',
        'a1b2c3-bmc-10.0.0.0/24',
        '10.0.0.0/24',
        ['g-zone'],
      );
      expect(Object.fromEntries(resources.store)).toEqual({
        '10.0.0.0/24': 'res-10.0.0.0/24',
        '10.0.1.0/24': 'res-live',
      });
    });

    it('never moves a resource a ledger row keeps for another desired cidr', async () => {
      const resources = makeNetworkResources([{ address: '10.0.1.0/24', externalId: 'res-kept' }]);
      netbird.listNetworkResources.mockResolvedValue([
        liveResource('res-kept', '10.0.1.0/24', '(a1b2c3) BMC Management'),
      ]);
      const state = makeState({
        management: [
          { cidr: '10.0.0.0/24', label: 'BMC Management' },
          { cidr: '10.0.1.0/24', label: 'BMC Management' },
        ],
      });
      const service = build(netbird, state, makeLedger(CONVERGED), resources);

      await service.reconcileZone(ZONE.id);

      expect(netbird.updateNetworkResource).toHaveBeenCalledExactlyOnceWith(
        'net-1',
        'res-kept',
        expect.objectContaining({ name: 'a1b2c3-bmc-10.0.1.0/24', address: '10.0.1.0/24' }),
      );
      expect(netbird.createNetworkResource).toHaveBeenCalledExactlyOnceWith(
        'net-1',
        'a1b2c3-bmc-10.0.0.0/24',
        '10.0.0.0/24',
        ['g-zone'],
      );
    });

    it('gives a cidr that comes back twice one resource, under its first label, and keeps it on the next run', async () => {
      const resources = makeNetworkResources();
      const state = makeState({
        zones: [VPC_ZONE],
        management: [
          { cidr: '10.0.0.0/24', label: 'BMC Management' },
          { cidr: '10.0.0.0/24', label: 'OOB Management' },
        ],
        vpc: ['10.0.0.0/24', '192.168.0.0/24'],
      });
      const ledger = makeLedger(CONVERGED);

      await build(netbird, state, ledger, resources).reconcileZone(ZONE.id);

      expect(netbird.createNetworkResource.mock.calls).toEqual([
        ['net-1', 'a1b2c3-bmc-10.0.0.0/24', '10.0.0.0/24', ['g-zone']],
        ['net-1', 'a1b2c3-common-192.168.0.0/24', '192.168.0.0/24', ['g-zone']],
      ]);
      expect(Object.fromEntries(resources.store)).toEqual({
        '10.0.0.0/24': 'res-10.0.0.0/24',
        '192.168.0.0/24': 'res-192.168.0.0/24',
      });

      netbird.createNetworkResource.mockClear();
      netbird.listNetworkResources.mockResolvedValue([
        liveResource('res-10.0.0.0/24', '10.0.0.0/24', 'a1b2c3-bmc-10.0.0.0/24'),
        liveResource('res-192.168.0.0/24', '192.168.0.0/24', 'a1b2c3-common-192.168.0.0/24'),
      ]);
      await build(netbird, state, ledger, resources).reconcileZone(ZONE.id);

      expect(netbird.createNetworkResource).not.toHaveBeenCalled();
      expect(netbird.updateNetworkResource).not.toHaveBeenCalled();
      expect(netbird.deleteNetworkResource).not.toHaveBeenCalled();
    });
  });

  describe('teardown', () => {
    it('deletes every ledgered object in dependency order but never a shared group', async () => {
      const populated = makeLedger({ ...CONVERGED, ...LEGACY_ROWS });
      const resources = makeNetworkResources([
        { address: '10.0.0.0/24', externalId: 'res-a' },
        { address: '192.168.0.0/24', externalId: 'res-b' },
      ]);
      const service = build(netbird, makeState(), populated, resources);

      const result = await service.teardownZone(ZONE.id);

      expect(netbird.deletePolicy.mock.calls).toEqual([['pol-bridge-hosts'], ['pol-2'], ['pol-hydra-admins']]);
      expect(netbird.deleteNetworkResource).toHaveBeenCalledWith('net-1', 'res-a');
      expect(netbird.deleteNetworkResource).toHaveBeenCalledWith('net-1', 'res-b');
      expect(netbird.deleteRouter).toHaveBeenCalledWith('net-1', 'router-1');
      expect(netbird.deleteGroup.mock.calls).toEqual([['g-zone'], ['g-legacy-bridge'], ['g-legacy-hosts']]);
      expect(result.deletedKinds).toEqual([
        'policyBridgeHosts',
        'policySupport',
        'policyHydraAdmins',
        'networkResource',
        'router',
        'network',
        'zoneGroup',
        'bridgeGroup',
        'hostsGroup',
      ]);
      for (const { id } of SHARED_GROUPS) expect(netbird.deleteGroup).not.toHaveBeenCalledWith(id);
      expect(populated.store.size).toBe(0);
      expect(result.tornDown).toBe(true);
    });

    it('reports every kind a reconcile result names when the zone holds them all', async () => {
      const populated = makeLedger({ ...CONVERGED, ...LEGACY_ROWS, bridgeSetupKey: 'sk-zone-wide', bridgeRole: 'a1b2c3' });
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-a' }]);
      const service = build(netbird, makeState(), populated, resources);

      const result = await service.teardownZone(ZONE.id);

      expect([...result.deletedKinds].sort()).toEqual([...ReconcileKindSchema.options].sort());
      expect(Object.fromEntries(populated.store)).toEqual({ bridgeRole: 'a1b2c3' });
    });

    it('revokes the ledgered zone controller setup key before the rest of the teardown', async () => {
      const populated = makeLedger({ ...CONVERGED, bridgeSetupKey: 'sk-bridge' });
      const service = build(netbird, makeState(), populated);

      const result = await service.teardownZone(ZONE.id);

      expect(netbird.deleteSetupKey).toHaveBeenCalledWith('sk-bridge');
      expect(result.deletedKinds.indexOf('bridgeSetupKey')).toBeLessThan(result.deletedKinds.indexOf('zoneGroup'));
      expect(populated.store.size).toBe(0);
    });

    it('clears the zone controller setup key row when the key is already gone in NetBird', async () => {
      const populated = makeLedger({ bridgeSetupKey: 'sk-bridge' });
      netbird.deleteSetupKey.mockRejectedValue(new NotFoundException('NetBird resource not found'));
      const service = build(netbird, makeState(), populated);

      const result = await service.teardownZone(ZONE.id);

      expect(result.deletedKinds).toContain('bridgeSetupKey');
      expect(populated.store.has('bridgeSetupKey')).toBe(false);
    });

    it('keeps the zone controller setup key row for retry when revocation fails', async () => {
      const populated = makeLedger({ bridgeSetupKey: 'sk-bridge' });
      netbird.deleteSetupKey.mockRejectedValue(new Error('transient outage'));
      const service = build(netbird, makeState(), populated);

      const result = await service.teardownZone(ZONE.id);

      expect(result.deletedKinds).not.toContain('bridgeSetupKey');
      expect(populated.store.has('bridgeSetupKey')).toBe(true);
    });

    it('deletes the key of every zone controller of the zone before the zone group, and reports bridgeSetupKey once', async () => {
      const populated = makeLedger({ ...CONVERGED, bridgeSetupKey: 'sk-zone-wide' });
      const zctrlKeys = makeZctrlKeys([
        { zoneId: ZONE.id, bridgeId: ZCTRL_DEVICE_A, externalId: 'sk-a' },
        { zoneId: ZONE.id, bridgeId: ZCTRL_DEVICE_B, externalId: 'sk-b' },
        { zoneId: DELETED_ZONE.id, bridgeId: ZCTRL_DEVICE_A, externalId: 'sk-other-zone' },
      ]);
      const service = build(netbird, makeState(), populated, makeNetworkResources(), CONFIG, makeGrants(), zctrlKeys);

      const result = await service.teardownZone(ZONE.id);

      expect(netbird.deleteSetupKey.mock.calls).toEqual([['sk-a'], ['sk-b'], ['sk-zone-wide']]);
      expect(netbird.deleteSetupKey.mock.invocationCallOrder.at(-1)!).toBeLessThan(
        netbird.deleteGroup.mock.invocationCallOrder[0]!,
      );
      expect(result.deletedKinds.filter((kind) => kind === 'bridgeSetupKey')).toHaveLength(1);
      expect(zctrlKeys.rows).toEqual([{ zoneId: DELETED_ZONE.id, bridgeId: ZCTRL_DEVICE_A, externalId: 'sk-other-zone' }]);
    });

    it('keeps the row of a zone controller key whose delete fails, and drops the row of one NetBird no longer has', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const zctrlKeys = makeZctrlKeys([
        { zoneId: ZONE.id, bridgeId: ZCTRL_DEVICE_A, externalId: 'sk-a' },
        { zoneId: ZONE.id, bridgeId: ZCTRL_DEVICE_B, externalId: 'sk-b' },
      ]);
      netbird.deleteSetupKey.mockImplementation(async (id: string) => {
        if (id === 'sk-a') throw new Error('transient outage');
        throw new NotFoundException('NetBird resource not found');
      });
      const service = build(netbird, makeState(), makeLedger(), makeNetworkResources(), CONFIG, makeGrants(), zctrlKeys);

      const result = await service.teardownZone(ZONE.id);

      expect(result.deletedKinds).toEqual(['bridgeSetupKey']);
      expect(zctrlKeys.rows.map((row) => row.externalId)).toEqual(['sk-a']);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('sk-a'));
    });

    it('goes on with the remaining kinds when one delete throws', async () => {
      const populated = makeLedger({ ...CONVERGED, policyBridgeHosts: 'pol-1' });
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-a' }]);
      netbird.deletePolicy.mockImplementation(async (id: string) => {
        if (id === 'pol-1') throw new Error('boom');
      });
      const service = build(netbird, makeState(), populated, resources);

      const result = await service.teardownZone(ZONE.id);

      expect(netbird.deletePolicy).toHaveBeenCalledWith('pol-2');
      expect(netbird.deleteNetworkResource).toHaveBeenCalledWith('net-1', 'res-a');
      expect(netbird.deleteRouter).toHaveBeenCalledWith('net-1', 'router-1');
      expect(netbird.deleteGroup).toHaveBeenCalledWith('g-zone');
      expect(result.deletedKinds).not.toContain('policyBridgeHosts');
      expect(Object.fromEntries(populated.store)).toEqual({ policyBridgeHosts: 'pol-1' });
      expect(result.tornDown).toBe(true);
    });

    it('treats a NotFound delete as success and clears the row', async () => {
      const populated = makeLedger({ network: 'net-1', router: 'router-1' });
      netbird.deleteRouter.mockRejectedValue(new NotFoundException('NetBird resource not found'));
      const service = build(netbird, makeState(), populated);

      const result = await service.teardownZone(ZONE.id);

      expect(result.deletedKinds).toContain('router');
      expect(populated.store.size).toBe(0);
    });

    it('drops the router and resource rows with no delete when the network row is already gone', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const populated = makeLedger({ router: 'router-1' });
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-a' }]);
      const service = build(netbird, makeState(), populated, resources);

      const result = await service.teardownZone(ZONE.id);

      expect(netbird.deleteNetworkResource).not.toHaveBeenCalled();
      expect(netbird.deleteRouter).not.toHaveBeenCalled();
      expect(result.deletedKinds).toEqual(['networkResource', 'router']);
      expect(resources.store.size).toBe(0);
      expect(populated.store.size).toBe(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('router-1'));
    });

    it('drops the router row on the next pass when its delete failed and the network delete went through', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const populated = makeLedger({ network: 'net-1', router: 'router-1', zoneGroup: 'g-zone' });
      netbird.deleteRouter.mockRejectedValueOnce(new Error('502 bad gateway'));
      const service = build(netbird, makeState(), populated);

      const first = await service.teardownZone(ZONE.id);
      const second = await service.teardownZone(ZONE.id);

      expect(first.deletedKinds).toEqual(['network', 'zoneGroup']);
      expect(second.deletedKinds).toEqual(['router']);
      expect(netbird.deleteRouter).toHaveBeenCalledOnce();
      expect(populated.store.size).toBe(0);
    });

    it('reports no network resource deleted when every resource delete fails', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const populated = makeLedger({ network: 'net-1' });
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-a' }]);
      netbird.deleteNetworkResource.mockRejectedValue(new Error('500'));
      netbird.deleteNetwork.mockRejectedValue(new Error('network still has resources'));
      const service = build(netbird, makeState(), populated, resources);

      const result = await service.teardownZone(ZONE.id);

      expect(result.deletedKinds).toEqual([]);
      expect(resources.store.size).toBe(1);
      expect(populated.store.size).toBe(1);
    });

    it('tears down a soft-deleted zone on reconcile, revoking its grants first', async () => {
      const populated = makeLedger(CONVERGED);
      const grants = makeGrants();
      const state = makeState({ zones: [], deletedZones: [DELETED_ZONE] });
      const service = build(netbird, state, populated, makeNetworkResources(), CONFIG, grants);

      const result = await service.reconcileZone(DELETED_ZONE.id);

      expect(result.tornDown).toBe(true);
      expect(populated.store.size).toBe(0);
      expect(grants.revokeActiveForZone).toHaveBeenCalledExactlyOnceWith(DELETED_ZONE.id);
      expect(grants.revokeActiveForZone.mock.invocationCallOrder[0]!).toBeLessThan(
        netbird.deletePolicy.mock.invocationCallOrder[0]!,
      );
    });

    it('throws not found for a zone with no Zone row and tears nothing down', async () => {
      const populated = makeLedger(CONVERGED);
      const grants = makeGrants();
      const service = build(netbird, makeState({ zones: [] }), populated, makeNetworkResources(), CONFIG, grants);

      await expect(service.reconcileZone(ZONE.id)).rejects.toThrow(NotFoundException);

      for (const write of writes(netbird)) expect(write).not.toHaveBeenCalled();
      expect(grants.revokeActiveForZone).not.toHaveBeenCalled();
      expect(Object.fromEntries(populated.store)).toEqual(CONVERGED);
    });

    it('plans the teardown of a soft-deleted zone, sends none of it and revokes no grant', async () => {
      const populated = makeLedger(CONVERGED);
      const grants = makeGrants();
      const zctrlKeys = makeZctrlKeys([{ zoneId: DELETED_ZONE.id, bridgeId: ZCTRL_DEVICE_A, externalId: 'sk-a' }]);
      const state = makeState({ zones: [], deletedZones: [DELETED_ZONE] });
      const service = build(netbird, state, populated, makeNetworkResources(), CONFIG, grants, zctrlKeys);

      const result = await service.planZone(DELETED_ZONE.id);

      expect(result.tornDown).toBe(true);
      expect(result.plan).toEqual([
        { op: 'delete', target: 'setupKey', id: 'sk-a' },
        { op: 'delete', target: 'policy', id: 'pol-2' },
        { op: 'delete', target: 'router', id: 'router-1' },
        { op: 'delete', target: 'network', id: 'net-1' },
        { op: 'delete', target: 'group', id: 'g-zone' },
      ]);
      for (const write of writes(netbird)) expect(write).not.toHaveBeenCalled();
      expect(grants.revokeActiveForZone).not.toHaveBeenCalled();
      expect(Object.fromEntries(populated.store)).toEqual(CONVERGED);
      expect(zctrlKeys.delete).not.toHaveBeenCalled();
      expect(zctrlKeys.rows).toHaveLength(1);
    });
  });

  describe('a zone that is pending approval', () => {
    const PENDING_ZONE = { ...ZONE, approvalState: 'PENDING' as const };

    it('creates no group, network, router, resource or policy on reconcile', async () => {
      const ledger = makeLedger();
      const resources = makeNetworkResources();
      const state = makeState({ zones: [], deletedZones: [PENDING_ZONE] });
      const service = build(netbird, state, ledger, resources);

      const result = await service.reconcileZone(PENDING_ZONE.id);

      expect(result.createdKinds).toEqual([]);
      for (const write of writes(netbird)) expect(write).not.toHaveBeenCalled();
      expect(ledger.store.size).toBe(0);
      expect(resources.store.size).toBe(0);
    });

    it('tears down the objects it already holds and revokes its grants', async () => {
      const populated = makeLedger(CONVERGED);
      const grants = makeGrants();
      const state = makeState({ zones: [], deletedZones: [PENDING_ZONE] });
      const service = build(netbird, state, populated, makeNetworkResources(), CONFIG, grants);

      const result = await service.reconcileZone(PENDING_ZONE.id);

      expect(result.tornDown).toBe(true);
      expect(populated.store.size).toBe(0);
      expect(netbird.deleteGroup).toHaveBeenCalledWith('g-zone');
      expect(grants.revokeActiveForZone).toHaveBeenCalledExactlyOnceWith(PENDING_ZONE.id);
    });

    it('plans only the teardown, sends none of it and revokes no grant', async () => {
      const populated = makeLedger(CONVERGED);
      const grants = makeGrants();
      const state = makeState({ zones: [], deletedZones: [PENDING_ZONE] });
      const service = build(netbird, state, populated, makeNetworkResources(), CONFIG, grants);

      const result = await service.planZone(PENDING_ZONE.id);

      expect(result.plan.length).toBeGreaterThan(0);
      expect(result.plan.every((entry) => entry.op === 'delete')).toBe(true);
      for (const write of writes(netbird)) expect(write).not.toHaveBeenCalled();
      expect(grants.revokeActiveForZone).not.toHaveBeenCalled();
      expect(Object.fromEntries(populated.store)).toEqual(CONVERGED);
    });

    it('plans no create on a zone with an empty ledger', async () => {
      const state = makeState({ zones: [], deletedZones: [PENDING_ZONE] });
      const service = build(netbird, state, makeLedger(), makeNetworkResources());

      const result = await service.planZone(PENDING_ZONE.id);

      expect(result.plan).toEqual([]);
      expect(result.createdKinds).toEqual([]);
    });

    it('is swept by the pass of every zone like a soft-deleted zone, and an approved zone still converges', async () => {
      const ledger = makeZoneLedger();
      const approved = { ...ZONE, id: '77777777-7777-4777-8777-777777777777', uuidSuffix: 'e5e5e5', name: 'zone-e' };
      const pending = { ...PENDING_ZONE, id: '88888888-8888-4888-8888-888888888888', uuidSuffix: 'f6f6f6' };
      ledger.store.set(`${pending.id}/zoneGroup`, 'g-pending');
      ledger.store.set(`${pending.id}/network`, 'net-pending');
      const grants = makeGrants();
      const state = makeState({ zones: [approved], deletedZones: [pending], management: [] });
      const service = build(netbird, state, ledger, makeNetworkResources(), CONFIG, grants);

      const result = await service.reconcileAll();

      expect(result.results.map(({ zoneId, tornDown }) => [zoneId, tornDown])).toEqual([
        [approved.id, false],
        [pending.id, true],
      ]);
      expect(netbird.deleteNetwork.mock.calls).toEqual([['net-pending']]);
      expect(netbird.deleteGroup.mock.calls).toEqual([['g-pending']]);
      expect(grants.revokeActiveForZone).toHaveBeenCalledExactlyOnceWith(pending.id);
      expect([...ledger.store.keys()].filter((key) => key.startsWith(`${pending.id}/`))).toEqual([]);
    });

    it('is not swept when it is approved between the sweep read and its turn', async () => {
      const ledger = makeZoneLedger();
      ledger.store.set(`${PENDING_ZONE.id}/zoneGroup`, 'g-pending');
      const grants = makeGrants();
      const state = makeState({ zones: [], deletedZones: [PENDING_ZONE], management: [] });
      state.getZoneById.mockResolvedValue({ ...PENDING_ZONE, approvalState: 'APPROVED' as const });
      const service = build(netbird, state, ledger, makeNetworkResources(), CONFIG, grants);

      const result = await service.reconcileAll();

      expect(result.results).toEqual([]);
      expect(result.stuckZoneIds).toEqual([]);
      expect(netbird.deleteGroup).not.toHaveBeenCalled();
      expect(grants.revokeActiveForZone).not.toHaveBeenCalled();
      expect(ledger.store.get(`${PENDING_ZONE.id}/zoneGroup`)).toBe('g-pending');
    });
  });

  describe('the sweep of zones that are not active', () => {
    const ORPHAN = '55555555-5555-4555-8555-555555555555';
    const DELETED_ROWS = { zoneGroup: 'g-del', network: 'net-del', router: 'router-del', policySupport: 'pol-del' };

    function seed(ledger: ReturnType<typeof makeZoneLedger>, zoneId: string, rows: Record<string, string>) {
      for (const [kind, externalId] of Object.entries(rows)) ledger.store.set(`${zoneId}/${kind}`, externalId);
    }

    function zoneRows(ledger: ReturnType<typeof makeZoneLedger>, zoneId: string) {
      return [...ledger.store.keys()].filter((key) => key.startsWith(`${zoneId}/`));
    }

    function deletedZone(day: number): ZoneRow {
      return {
        ...DELETED_ZONE,
        id: `${String(day).padStart(8, '0')}-4444-4444-8444-444444444444`,
        deletedAt: new Date(Date.UTC(2026, 10, day)),
      };
    }

    it('tears down a ledgered soft-deleted zone after the active zones, revoking its grants first', async () => {
      const ledger = makeZoneLedger();
      seed(ledger, ZONE.id, CONVERGED);
      seed(ledger, DELETED_ZONE.id, DELETED_ROWS);
      const grants = makeGrants();
      const state = makeState({ management: [], deletedZones: [DELETED_ZONE] });
      const service = build(netbird, state, ledger, makeNetworkResources(), CONFIG, grants);

      const result = await service.reconcileAll();

      expect(result.results.map(({ zoneId, tornDown }) => [zoneId, tornDown])).toEqual([
        [ZONE.id, false],
        [DELETED_ZONE.id, true],
      ]);
      expect(netbird.deletePolicy.mock.calls).toEqual([['pol-del']]);
      expect(netbird.deleteRouter.mock.calls).toEqual([['net-del', 'router-del']]);
      expect(netbird.deleteNetwork.mock.calls).toEqual([['net-del']]);
      expect(netbird.deleteGroup.mock.calls).toEqual([['g-del']]);
      expect(grants.revokeActiveForZone).toHaveBeenCalledExactlyOnceWith(DELETED_ZONE.id);
      expect(grants.revokeActiveForZone.mock.invocationCallOrder[0]!).toBeLessThan(
        netbird.deletePolicy.mock.invocationCallOrder[0]!,
      );
      expect(zoneRows(ledger, DELETED_ZONE.id)).toEqual([]);
      expect(zoneRows(ledger, ZONE.id)).toHaveLength(4);
    });

    it('sweeps a soft-deleted zone whose only rows left are zone controller keys', async () => {
      const ledger = makeZoneLedger();
      seed(ledger, ZONE.id, CONVERGED);
      const zctrlKeys = makeZctrlKeys([
        { zoneId: DELETED_ZONE.id, bridgeId: ZCTRL_DEVICE_A, externalId: 'sk-a' },
        { zoneId: ZONE.id, bridgeId: ZCTRL_DEVICE_B, externalId: 'sk-live' },
      ]);
      const state = makeState({ management: [], deletedZones: [DELETED_ZONE] });
      const service = build(netbird, state, ledger, makeNetworkResources(), CONFIG, makeGrants(), zctrlKeys);

      const result = await service.reconcileAll();

      expect(result.results.map(({ zoneId, tornDown }) => [zoneId, tornDown])).toEqual([
        [ZONE.id, false],
        [DELETED_ZONE.id, true],
      ]);
      expect(netbird.deleteSetupKey.mock.calls).toEqual([['sk-a']]);
      expect(zctrlKeys.rows.map((row) => row.externalId)).toEqual(['sk-live']);
      expect(result.stuckZoneIds).toEqual([]);
    });

    it('never tears down an active zone that sent no zone controller heartbeat', async () => {
      const ledger = makeZoneLedger();
      seed(ledger, ZONE.id, CONVERGED);
      const grants = makeGrants();
      const state = makeState({ management: [], zctrls: [] });
      const service = build(netbird, state, ledger, makeNetworkResources(), CONFIG, grants);

      const result = await service.reconcileAll();

      expect(result).toEqual({
        mode: 'apply',
        results: [{ zoneId: ZONE.id, createdKinds: [], updatedKinds: [], deletedKinds: [], tornDown: false }],
        errors: [],
        deferredZoneIds: [],
        stuckZoneIds: [],
        unknownZoneIds: [],
      });
      for (const write of writes(netbird)) expect(write).not.toHaveBeenCalled();
      expect(grants.revokeActiveForZone).not.toHaveBeenCalled();
      expect(zoneRows(ledger, ZONE.id)).toHaveLength(4);
    });

    it('logs and skips a ledgered zone id the Zone table does not have', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const ledger = makeZoneLedger();
      seed(ledger, ORPHAN, { zoneGroup: 'g-orphan', network: 'net-orphan' });
      const grants = makeGrants();
      const service = build(netbird, makeState({ zones: [] }), ledger, makeNetworkResources(), CONFIG, grants);

      const result = await service.reconcileAll();

      expect(result.unknownZoneIds).toEqual([ORPHAN]);
      expect(result.results).toEqual([]);
      for (const write of writes(netbird)) expect(write).not.toHaveBeenCalled();
      expect(grants.revokeActiveForZone).not.toHaveBeenCalled();
      expect(zoneRows(ledger, ORPHAN)).toHaveLength(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(ORPHAN));
    });

    it('stops at the teardown cap and leaves the other soft-deleted zones for the next run', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const zones = Array.from({ length: MAX_TEARDOWNS_PER_RUN + 2 }, (_, day) => deletedZone(day + 1));
      const ledger = makeZoneLedger();
      for (const zone of zones) seed(ledger, zone.id, { zoneGroup: `g-${zone.id}` });
      const grants = makeGrants();
      const state = makeState({ zones: [], deletedZones: zones });
      const service = build(netbird, state, ledger, makeNetworkResources(), CONFIG, grants);

      const result = await service.reconcileAll();

      const torn = zones.slice(0, MAX_TEARDOWNS_PER_RUN).map((zone) => zone.id);
      const deferred = zones.slice(MAX_TEARDOWNS_PER_RUN).map((zone) => zone.id);
      expect(result.results.map((entry) => entry.zoneId)).toEqual(torn);
      expect(result.deferredZoneIds).toEqual(deferred);
      expect(netbird.deleteGroup.mock.calls).toEqual(torn.map((id) => [`g-${id}`]));
      expect(grants.revokeActiveForZone.mock.calls).toEqual(torn.map((id) => [id]));
      for (const id of deferred) expect(zoneRows(ledger, id)).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(deferred.join(', ')));
    });

    it('gives a zone that became active before its turn no slot of the cap', async () => {
      const zones = Array.from({ length: MAX_TEARDOWNS_PER_RUN + 1 }, (_, day) => deletedZone(day + 1));
      const [flipped, ...rest] = zones;
      const ledger = makeZoneLedger();
      for (const zone of zones) seed(ledger, zone.id, { zoneGroup: `g-${zone.id}` });
      const state = makeState({ zones: [], deletedZones: zones });
      state.getZoneById.mockImplementation(async (id: string) =>
        id === flipped!.id ? { ...flipped!, deletedAt: null } : null,
      );
      const service = build(netbird, state, ledger, makeNetworkResources(), CONFIG, makeGrants());

      const result = await service.reconcileAll();

      expect(result.results.map((entry) => entry.zoneId)).toEqual(rest.map((zone) => zone.id));
      expect(result.deferredZoneIds).toEqual([]);
      expect(result.stuckZoneIds).toEqual([]);
      expect(zoneRows(ledger, flipped!.id)).toHaveLength(1);
    });

    it('gives a teardown that removes no row no slot of the cap and reports its zone as stuck', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const stuck = Array.from({ length: MAX_TEARDOWNS_PER_RUN }, (_, day) => deletedZone(day + 1));
      const newest = deletedZone(MAX_TEARDOWNS_PER_RUN + 1);
      const ledger = makeZoneLedger();
      for (const zone of stuck) seed(ledger, zone.id, { zoneGroup: `g-stuck-${zone.id}` });
      seed(ledger, newest.id, { zoneGroup: 'g-newest' });
      netbird.deleteGroup.mockImplementation(async (id: string) => {
        if (id.startsWith('g-stuck-')) throw new Error('group is linked to a setup key');
      });
      const state = makeState({ zones: [], deletedZones: [...stuck, newest] });
      const service = build(netbird, state, ledger, makeNetworkResources(), CONFIG, makeGrants());

      const result = await service.reconcileAll();

      const stuckIds = stuck.map((zone) => zone.id);
      expect(result.stuckZoneIds).toEqual(stuckIds);
      expect(result.deferredZoneIds).toEqual([]);
      expect(result.results.map((entry) => entry.zoneId)).toEqual([...stuckIds, newest.id]);
      expect(zoneRows(ledger, newest.id)).toEqual([]);
      for (const id of stuckIds) expect(zoneRows(ledger, id)).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(stuckIds.join(', ')));
    });

    it('tears the zone down when grant revocation throws', async () => {
      vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const ledger = makeZoneLedger();
      seed(ledger, DELETED_ZONE.id, DELETED_ROWS);
      const grants = makeGrants();
      grants.revokeActiveForZone.mockRejectedValue(new Error('db down'));
      const state = makeState({ zones: [], deletedZones: [DELETED_ZONE] });
      const service = build(netbird, state, ledger, makeNetworkResources(), CONFIG, grants);

      const result = await service.reconcileAll();

      expect(result.results).toEqual([expect.objectContaining({ zoneId: DELETED_ZONE.id, tornDown: true })]);
      expect(result.errors).toEqual([]);
      expect(zoneRows(ledger, DELETED_ZONE.id)).toEqual([]);
    });

    it('reports a zone whose teardown throws and goes on with the next one', async () => {
      vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const [first, second] = [deletedZone(1), deletedZone(2)];
      const ledger = makeZoneLedger();
      seed(ledger, first.id, { zoneGroup: 'g-first' });
      seed(ledger, second.id, { zoneGroup: 'g-second' });
      const read = ledger.get.getMockImplementation()!;
      ledger.get.mockImplementation(async (zoneId: string, kind: string) => {
        if (zoneId === first.id) throw new Error('ledger down');
        return read(zoneId, kind);
      });
      const state = makeState({ zones: [], deletedZones: [first, second] });
      const service = build(netbird, state, ledger, makeNetworkResources(), CONFIG, makeGrants());

      const result = await service.reconcileAll();

      expect(result.errors).toEqual([{ zoneId: first.id, message: 'ledger down' }]);
      expect(result.results.map((entry) => entry.zoneId)).toEqual([second.id]);
      expect(netbird.deleteGroup.mock.calls).toEqual([['g-second']]);
    });

    it('never visits a soft-deleted zone whose only row is a bridge role', async () => {
      const ledger = makeZoneLedger();
      seed(ledger, DELETED_ZONE.id, { bridgeRole: 'd4d4d4' });
      const grants = makeGrants();
      const state = makeState({ zones: [], deletedZones: [DELETED_ZONE] });
      const service = build(netbird, state, ledger, makeNetworkResources(), CONFIG, grants);

      const result = await service.reconcileAll();

      expect(ledger.listZoneIds.mock.calls[0]?.[0]).not.toContain('bridgeRole');
      expect(result.results).toEqual([]);
      expect(grants.revokeActiveForZone).not.toHaveBeenCalled();
      expect(zoneRows(ledger, DELETED_ZONE.id)).toHaveLength(1);
    });

    it('lists the zones of every ledger kind but bridgeRole, in teardown order', async () => {
      const ledger = makeZoneLedger();
      const service = build(netbird, makeState({ zones: [] }), ledger);

      await service.reconcileAll();

      expect(ledger.listZoneIds).toHaveBeenCalledExactlyOnceWith([
        'bridgeSetupKey',
        'policyBridgeHosts',
        'policySupport',
        'policyHydraAdmins',
        'router',
        'network',
        'zoneGroup',
        'bridgeGroup',
        'hostsGroup',
      ]);
    });

    it.each(LEDGER_KINDS.filter((kind) => kind !== 'bridgeRole'))(
      'tears down a soft-deleted zone whose only row is a %s row',
      async (kind) => {
        vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const ledger = makeZoneLedger();
        seed(ledger, DELETED_ZONE.id, { [kind]: `ext-${kind}` });
        const state = makeState({ zones: [], deletedZones: [DELETED_ZONE] });
        const service = build(netbird, state, ledger);

        const result = await service.reconcileAll();

        expect(result.results).toEqual([
          { zoneId: DELETED_ZONE.id, createdKinds: [], updatedKinds: [], deletedKinds: [kind], tornDown: true },
        ]);
        expect(zoneRows(ledger, DELETED_ZONE.id)).toEqual([]);
      },
    );
  });

  describe('in plan mode', () => {
    const PLANNING: NetbirdZoneAccessConfig = { ...CONFIG, mode: 'plan' };
    const DELETED_ROWS = { zoneGroup: 'g-del', network: 'net-del', router: 'router-del', policySupport: 'pol-del' };

    function expectNoWrite(
      ledger: ReturnType<typeof makeLedger>,
      resources: ReturnType<typeof makeNetworkResources>,
      grants: ReturnType<typeof makeGrants>,
    ) {
      for (const write of writes(netbird)) expect(write).not.toHaveBeenCalled();
      expect(netbird.createSetupKey).not.toHaveBeenCalled();
      expect(ledger.upsert).not.toHaveBeenCalled();
      expect(ledger.delete).not.toHaveBeenCalled();
      expect(resources.upsert).not.toHaveBeenCalled();
      expect(resources.delete).not.toHaveBeenCalled();
      expect(grants.revokeActiveForZone).not.toHaveBeenCalled();
    }

    it('reconciles a zone into a plan and sends no write to NetBird or the ledger', async () => {
      const ledger = makeLedger();
      const resources = makeNetworkResources();
      const grants = makeGrants();
      const service = build(netbird, makeState(), ledger, resources, PLANNING, grants);

      const result = await service.reconcileZone(ZONE.id);

      expect(result.plan).toEqual([
        { op: 'create', target: 'group', name: ZONE_NAME },
        { op: 'create', target: 'network', name: ZONE_NAME },
        { op: 'create', target: 'router' },
        { op: 'create', target: 'networkResource', name: 'a1b2c3-mgmt-10.0.0.0/24' },
        { op: 'create', target: 'policy', name: ZONE_NAME },
      ]);
      expect(result.createdKinds).toEqual(['zoneGroup', 'network', 'router', 'networkResource', 'policySupport']);
      expectNoWrite(ledger, resources, grants);
    });

    it('plans the update of a ledgered router whose flag differs from the setting and sends no write or log', async () => {
      const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      netbird.listGroups.mockResolvedValue([...SHARED_GROUPS, { id: 'g-zone', name: ZONE_NAME, peers: null }]);
      netbird.listNetworks.mockResolvedValue([{ id: 'net-1', name: ZONE_NAME }]);
      netbird.listRouters.mockResolvedValue([{ id: 'router-1', peer_groups: ['g-zone'], masquerade: true }]);
      netbird.listPolicies.mockResolvedValue([supportPolicy('pol-2', ['g-zone'])]);
      netbird.listNetworkResources.mockResolvedValue([liveResource('res-1', '10.0.0.0/24', 'a1b2c3-mgmt-10.0.0.0/24')]);
      const ledger = makeLedger(CONVERGED);
      const resources = makeNetworkResources([{ address: '10.0.0.0/24', externalId: 'res-1' }]);
      const grants = makeGrants();
      const service = build(netbird, makeState(), ledger, resources, { ...PLANNING, routerMasquerade: false }, grants);

      const result = await service.reconcileZone(ZONE.id);

      expect(result.plan).toEqual([{ op: 'update', target: 'router', id: 'router-1' }]);
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Set masquerade'));
      expectNoWrite(ledger, resources, grants);
    });

    it('plans the teardown of a soft-deleted zone and keeps its grants', async () => {
      const ledger = makeLedger(CONVERGED);
      const resources = makeNetworkResources();
      const grants = makeGrants();
      const state = makeState({ zones: [], deletedZones: [DELETED_ZONE] });
      const service = build(netbird, state, ledger, resources, PLANNING, grants);

      const result = await service.reconcileZone(DELETED_ZONE.id);

      expect(result.tornDown).toBe(true);
      expect(result.plan).toEqual([
        { op: 'delete', target: 'policy', id: 'pol-2' },
        { op: 'delete', target: 'router', id: 'router-1' },
        { op: 'delete', target: 'network', id: 'net-1' },
        { op: 'delete', target: 'group', id: 'g-zone' },
      ]);
      expectNoWrite(ledger, resources, grants);
      expect(Object.fromEntries(ledger.store)).toEqual(CONVERGED);
    });

    it('tears down by plan on the zone.deactivated path', async () => {
      const ledger = makeLedger(CONVERGED);
      const resources = makeNetworkResources();
      const grants = makeGrants();
      const service = build(netbird, makeState(), ledger, resources, PLANNING, grants);

      const result = await service.teardownZone(ZONE.id);

      expect(result.deletedKinds).toEqual(['policySupport', 'router', 'network', 'zoneGroup']);
      expect(result.plan).toHaveLength(4);
      expectNoWrite(ledger, resources, grants);
    });

    it('runs the pass of every zone into plans, the sweep included', async () => {
      const ledger = makeZoneLedger();
      for (const [kind, externalId] of Object.entries(CONVERGED)) ledger.store.set(`${ZONE.id}/${kind}`, externalId);
      for (const [kind, externalId] of Object.entries(DELETED_ROWS)) {
        ledger.store.set(`${DELETED_ZONE.id}/${kind}`, externalId);
      }
      const resources = makeNetworkResources();
      const grants = makeGrants();
      const state = makeState({ management: [], deletedZones: [DELETED_ZONE] });
      const service = build(netbird, state, ledger, resources, PLANNING, grants);

      const result = await service.reconcileAll();

      expect(result.mode).toBe('plan');
      expect(result.errors).toEqual([]);
      expect(result.results.map(({ zoneId, tornDown, plan }) => [zoneId, tornDown, plan])).toEqual([
        [ZONE.id, false, []],
        [
          DELETED_ZONE.id,
          true,
          [
            { op: 'delete', target: 'policy', id: 'pol-del' },
            { op: 'delete', target: 'router', id: 'router-del' },
            { op: 'delete', target: 'network', id: 'net-del' },
            { op: 'delete', target: 'group', id: 'g-del' },
          ],
        ],
      ]);
      expectNoWrite(ledger, resources, grants);
      expect(ledger.store.size).toBe(8);
    });
  });

  describe('concurrent reconciles', () => {
    const ZONE_B = { ...ZONE, id: '22222222-2222-4222-8222-222222222222', uuidSuffix: 'b2b2b2', name: 'zone-b' };

    it('runs two reconciles of one new zone one after the other, so it gets one group, network, router and policy', async () => {
      const service = build(netbird, makeState(), makeLedger());

      await Promise.all([service.reconcileZone(ZONE.id), service.reconcileZone(ZONE.id)]);

      expect(netbird.createGroup).toHaveBeenCalledOnce();
      expect(netbird.createNetwork).toHaveBeenCalledOnce();
      expect(netbird.createRouter).toHaveBeenCalledOnce();
      expect(netbird.createPolicy).toHaveBeenCalledOnce();
    });

    it('keeps the zone controller peer of each of two zones reconciled at once in the shared group of zone controllers', async () => {
      const peers = new Map<string, string[]>();
      netbird.listPeers.mockResolvedValue([
        { id: 'peer-a', hostname: 'bridge-a', ip: '100.64.0.5' },
        { id: 'peer-b', hostname: 'bridge-b', ip: '100.64.0.6' },
      ]);
      netbird.getGroup.mockImplementation(async (id: string) => {
        const read = [...(peers.get(id) ?? [])];
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { ...liveGroup(id), peers: read };
      });
      netbird.updateGroup.mockImplementation(async (group: { id: string }, name: string, groupPeers: string[]) => {
        peers.set(group.id, groupPeers);
        return { id: group.id, name };
      });
      const state = makeState({ zones: [ZONE, ZONE_B] });
      state.getZoneZctrlIdentities.mockImplementation(async (zoneId: string) => [
        zoneId === ZONE.id
          ? { instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: false }
          : { instanceId: 'bridge-b', netbirdIp: '100.64.0.6', inMaintenance: false },
      ]);
      const service = build(netbird, state, makeZoneLedger());

      await Promise.all([service.reconcileZone(ZONE.id), service.reconcileZone(ZONE_B.id)]);

      expect(peers.get('grp-bridges')).toEqual(['peer-a', 'peer-b']);
    });

    it('refuses with 409 a reconcile of a zone that another reconcile holds past the wait, and sends no write', async () => {
      const redis = memoryRedis();
      await redis.setIfAbsent(zoneLockKey(ZONE.id), 'another-run', 60);
      const service = build(
        netbird,
        makeState(),
        makeLedger(),
        makeNetworkResources(),
        CONFIG,
        makeGrants(),
        makeZctrlKeys(),
        new NetbirdLocks(redis, { ttlSeconds: 60, waitMs: 20, pollMs: 1 }),
      );

      await expect(service.reconcileZone(ZONE.id)).rejects.toThrow(ConflictException);
      expect(netbird.listGroups).not.toHaveBeenCalled();
      for (const write of writes(netbird)) expect(write).not.toHaveBeenCalled();
      expect(await redis.get(zoneLockKey(ZONE.id))).toBe('another-run');
    });

    it('reports a zone of the pass of every zone whose lock another reconcile holds, and reconciles the others', async () => {
      const redis = memoryRedis();
      await redis.setIfAbsent(zoneLockKey(ZONE.id), 'another-run', 60);
      vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const service = build(
        netbird,
        makeState({ zones: [ZONE, ZONE_B] }),
        makeZoneLedger(),
        makeNetworkResources(),
        CONFIG,
        makeGrants(),
        makeZctrlKeys(),
        new NetbirdLocks(redis, { ttlSeconds: 60, waitMs: 20, pollMs: 1 }),
      );

      const result = await service.reconcileAll();

      expect(result.results.map((zone) => zone.zoneId)).toEqual([ZONE_B.id]);
      expect(result.errors).toEqual([
        { zoneId: ZONE.id, message: `Another NetBird reconcile of zone ${ZONE.id} is still running` },
      ]);
    });

    it('takes the zone lock for the teardown of a zone', async () => {
      const redis = memoryRedis();
      await redis.setIfAbsent(zoneLockKey(DELETED_ZONE.id), 'another-run', 60);
      const service = build(
        netbird,
        makeState({ zones: [], deletedZones: [DELETED_ZONE] }),
        makeLedger({ zoneGroup: 'g-del' }),
        makeNetworkResources(),
        CONFIG,
        makeGrants(),
        makeZctrlKeys(),
        new NetbirdLocks(redis, { ttlSeconds: 60, waitMs: 20, pollMs: 1 }),
      );

      await expect(service.teardownZone(DELETED_ZONE.id)).rejects.toThrow(ConflictException);
      expect(netbird.deleteGroup).not.toHaveBeenCalled();
    });

    it('releases the zone lock when the reconcile fails', async () => {
      const redis = memoryRedis();
      netbird.createGroup.mockRejectedValueOnce(new Error('boom'));
      const service = build(
        netbird,
        makeState(),
        makeLedger(),
        makeNetworkResources(),
        CONFIG,
        makeGrants(),
        makeZctrlKeys(),
        new NetbirdLocks(redis, { ttlSeconds: 60, waitMs: 20, pollMs: 1 }),
      );

      await expect(service.reconcileZone(ZONE.id)).rejects.toThrow('boom');

      expect(await redis.get(zoneLockKey(ZONE.id))).toBeNull();
    });
  });

  describe('entry points', () => {
    it('reconcileAll resolves the shared groups once across all zones', async () => {
      const state = makeState({
        zones: [ZONE, { ...ZONE, id: '22222222-2222-2222-2222-222222222222', name: 'zone-b' }],
      });
      const service = build(netbird, state, makeLedger());

      await service.reconcileAll();

      expect(netbird.listGroups).toHaveBeenCalledOnce();
      expect(netbird.listNetworks).toHaveBeenCalledOnce();
      expect(netbird.listPolicies).toHaveBeenCalledOnce();
      expect(netbird.listPeers).toHaveBeenCalledOnce();
    });

    it('reconcileAll fails soft per zone', async () => {
      const state = makeState({
        zones: [ZONE, { ...ZONE, id: '22222222-2222-2222-2222-222222222222', name: 'zone-b' }],
      });
      netbird.createGroup.mockRejectedValueOnce(new Error('boom'));
      vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const service = build(netbird, state, makeLedger());

      const result = await service.reconcileAll();

      expect(result.results).toHaveLength(1);
      expect(result.results[0]?.zoneId).toBe('22222222-2222-2222-2222-222222222222');
      expect(result.errors).toEqual([{ zoneId: ZONE.id, message: 'boom' }]);
    });

    it('lists the ledger of a zone by its id alone, a soft-deleted one included', async () => {
      const state = makeState({ zones: [], deletedZones: [DELETED_ZONE] });
      const ledger = makeLedger({ zoneGroup: 'g-zone' });
      const service = build(netbird, state, ledger);

      await service.listLedger(DELETED_ZONE.id);

      expect(state.getZoneByIdWithDeleted).toHaveBeenCalledExactlyOnceWith(DELETED_ZONE.id);
      expect(ledger.listAll).toHaveBeenCalledExactlyOnceWith(DELETED_ZONE.id);
    });

    it('rejects the ledger of a zone id with no Zone row before it reads the ledger', async () => {
      const ledger = makeLedger({ zoneGroup: 'g-zone' });
      const service = build(netbird, makeState({ zones: [] }), ledger);

      await expect(service.listLedger(ZONE.id)).rejects.toThrow(NotFoundException);
      expect(ledger.listAll).not.toHaveBeenCalled();
    });

    it('rejects the plan of a zone id with no Zone row before it reads NetBird', async () => {
      const service = build(netbird, makeState({ zones: [] }), makeLedger());

      await expect(service.planZone(ZONE.id)).rejects.toThrow(NotFoundException);
      expect(netbird.listGroups).not.toHaveBeenCalled();
    });
  });
});
