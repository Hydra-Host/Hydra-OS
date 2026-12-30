// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import { createElement, type ComponentType, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ConfigTreeEntry, FleetConfig, StackConfig, ZonesConfig } from '@/contract';

const { fixtures } = vi.hoisted(() => ({ fixtures: new Map<string, unknown>() }));

vi.mock('@/lib/api', () => {
  const endpoint = (name: string) => ({
    useQuery: () => ({
      data: fixtures.get(name),
      dataUpdatedAt: 1,
      isPending: false,
      refetch: () => Promise.resolve({ data: fixtures.get(name) }),
    }),
    useMutation: () => ({
      isPending: false,
      data: undefined,
      mutate: () => {},
      mutateAsync: () => new Promise(() => {}),
    }),
  });
  return { tsr: new Proxy({}, { get: (_target, name) => endpoint(String(name)) }) };
});
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => () => ({}),
  Link: ({ to, hash, children }: { to: string; hash?: string; children: ReactNode }) =>
    createElement('a', { href: hash ? `${to}#${hash}` : to }, children),
  useBlocker: () => ({ status: 'idle', proceed: () => {}, reset: () => {} }),
  useNavigate: () => () => {},
  useSearch: () => undefined,
}));
vi.mock('@/lib/toast', () => ({ useToast: () => ({ ok: () => {}, error: () => {}, info: () => {} }) }));
vi.mock('@/lib/apply-context', () => ({
  useApplyRunner: () => ({ runOp: () => {}, busy: false, conflict: () => null }),
}));
vi.mock('@/lib/use-apply-confirm', () => ({
  useApplyConfirm: () => ({
    confirmApply: () => Promise.resolve({ proceed: false, allowDataLoss: false }),
    prompt: () => Promise.resolve(false),
  }),
}));
vi.mock('@/lib/use-log-stream', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-log-stream')>()),
  useLogStream: () => ({ open: () => {}, logHtml: '', logText: '', logRef: { current: null } }),
}));
vi.mock('@/lib/use-branch-checkout', () => ({
  useBranchCheckout: () => ({
    effective: () => ({ branch: 'master', error: null }),
    inputValue: () => 'master',
    setInput: () => {},
    pending: () => undefined,
    checkout: () => {},
    busy: false,
    rebuildRequired: false,
  }),
}));
vi.mock('@/features/runtime', () => ({
  useZoneRuntime: () => ({ zones: [], error: null, isPending: false }),
  ZoneRuntimeCard: () => null,
}));
vi.mock('@/components/config/section-rail', () => ({ SectionRail: () => null, scrollToSection: () => {} }));
vi.mock('@/components/manifest-viewer', () => ({ ManifestViewer: () => null }));
vi.mock('@/components/pending-banner', () => ({ PendingBanner: () => null }));

import { ConfigAdvancedPage } from '@/features/config/advanced-page';
import { ConfigFleetPage } from '@/features/config/fleet-page';
import { ConfigOverview } from '@/features/config/overview-page';
import { ConfigStackPage } from '@/features/config/stack-page';
import { ConfigZonesPage } from '@/features/config/zones-page';
import { ConfigDraftProvider } from '@/lib/config-draft';
import { AREA_SECTIONS, areaIsBuilt, KNOB_PREFIXES, knobAnchor, knobLocation, type ConfigArea } from './knob-location';

describe('knobLocation', () => {
  it('routes a hub env knob to the stack page under its own rail section', () => {
    expect(knobLocation('stackDefaults.hub.LOG_LEVEL')).toMatchObject({
      area: 'stack',
      route: '/config/stack',
      section: 'HUB',
    });
  });

  it('separates hub from spoke so the two service knob sets never share a section', () => {
    expect(knobLocation('stackDefaults.spoke.LOG_LEVEL')?.section).toBe('SPOKE');
    expect(knobLocation('stackDefaults.hub.LOG_LEVEL')?.section).toBe('HUB');
  });

  it('keeps every port on the stack page, derived ones included', () => {
    expect(knobLocation('ports.postgres')?.section).toBe('PORTS');
    expect(knobLocation('ports.grafana')?.section).toBe('PORTS');
  });

  it('prefers the longer prefix so stack.slot does not fall into the fleet rules', () => {
    expect(knobLocation('stack.slot')).toMatchObject({ area: 'stack', section: 'TOPOLOGY' });
  });

  it('sends a zone path to the zones page rather than the fleet page', () => {
    expect(knobLocation('fleet.zones."sim-zone".bridges')?.area).toBe('zones');
  });

  it('leaves fleet.autoStart to the advanced residue, since no fleet editor owns it', () => {
    expect(knobLocation('fleet.autoStart')).toBeNull();
  });

  it('anchors a fleet or zones path on its section, the element those pages render', () => {
    expect(knobLocation('fleet.network.cidr')?.anchor).toBe('NETWORK');
    expect(knobLocation('fleet.defaults.cpus')?.anchor).toBe('DEFAULTS');
    expect(knobLocation('fleet.zones."sim-zone".bridges')?.anchor).toBe('ZONES');
  });

  it('returns null for a path no editor owns yet', () => {
    expect(knobLocation('remoteInfra.enable')).toBeNull();
    expect(knobLocation('somethingBrandNew.flag')).toBeNull();
  });

  it('keeps every network knob on the stack page beside the mode it qualifies', () => {
    for (const path of ['lan.mode', 'lan.bindAddress', 'lan.datastoreAuth', 'lan.expose']) {
      expect(knobLocation(path), path).toMatchObject({ area: 'stack', section: 'STACK' });
    }
  });

  it('produces a fragment-safe anchor that survives dots and quotes', () => {
    expect(knobAnchor('identity.pg.user')).toBe('cfg-identity-pg-user');
    expect(knobAnchor('fleet.zones."sim-zone".bridges')).toBe('cfg-fleet-zones-sim-zone-bridges');
  });

  it('gives the same anchor to the deep link and the rail', () => {
    expect(knobLocation('ports.postgres')?.anchor).toBe(knobAnchor('ports.postgres'));
  });

  it('declares a rail section for every prefix the table can match', () => {
    for (const prefix of KNOB_PREFIXES) {
      const where = knobLocation(prefix);
      expect(where, prefix).not.toBeNull();
      expect(AREA_SECTIONS[where!.area], prefix).toContain(where!.section);
    }
  });
});

describe('areaIsBuilt', () => {
  it('reports the areas that have a route', () => {
    expect(areaIsBuilt('stack')).toBe(true);
    expect(areaIsBuilt('fleet')).toBe(true);
    expect(areaIsBuilt('zones')).toBe(true);
    expect(areaIsBuilt('advanced')).toBe(true);
  });

  it('reports every area as built, now that the last page exists', () => {
    expect(areaIsBuilt('advanced')).toBe(true);
  });

  it('answers for every area the classifier can return', () => {
    const areas = ['stackDefaults.hub.LOG_LEVEL', 'fleet.autoStart', 'fleet.zones.a.index', 'stackCounts.spoke']
      .map((p) => knobLocation(p)?.area)
      .filter((a): a is NonNullable<typeof a> => a !== undefined);
    expect(areas.every((a) => typeof areaIsBuilt(a) === 'boolean')).toBe(true);
  });
});

describe('knobLocation — the advanced area', () => {
  it('routes the behavioural forks to advanced, not to the service that names them', () => {
    expect(knobLocation('redisAcl.enable')?.area).toBe('advanced');
    expect(knobLocation('vrrpSim.enable')?.area).toBe('advanced');
    expect(knobLocation('stack.fleetNodeCount')?.area).toBe('advanced');
  });

  it('lets spoke.watch beat the bare spoke namespace, which belongs to the stack page', () => {
    expect(knobLocation('spoke.watch')?.area).toBe('advanced');
    expect(knobLocation('stackDefaults.spoke.LOG_LEVEL')?.area).toBe('stack');
  });

  it('files a spoke knob no reader consumes under INERT rather than under the spoke section', () => {
    expect(knobLocation('stackDefaults.spoke.AGENT_SSH_FORCE_REDEPLOY')).toMatchObject({
      area: 'advanced',
      section: 'INERT',
    });
    expect(knobLocation('stackDefaults.spoke.ANALYTICS_ENABLED')?.section).toBe('INERT');
  });

  it('routes the security keys and the checkout to their own sections', () => {
    expect(knobLocation('zoneCrypto.hubPrivateKey')?.section).toBe('ZONE CRYPTO');
    expect(knobLocation('polyrepo.hub.path')?.section).toBe('CHECKOUT');
  });

  it('names every section its rules can return, so no knob lands in a rail entry that is absent', () => {
    const sections = new Set(
      [
        'redisAcl.enable',
        'vrrpSim.enable',
        'spoke.watch',
        'stack.fleetNodeCount',
        'zoneCrypto.hubPrivateKey',
        'polyrepo.hub.path',
        'stackCounts.spoke',
      ]
        .map((path) => knobLocation(path)?.section)
        .filter((section): section is string => section !== undefined),
    );
    for (const section of sections) expect(AREA_SECTIONS.advanced).toContain(section);
  });
});

describe('knobLocation — completeness against the raw namespace', () => {
  it('owns every path family the catalog publishes, so none falls into the residue', () => {
    const catalogued = [
      'stackDefaults.hub.LOG_LEVEL',
      'stackDefaults.spoke.BRIDGE_SYNC_ENABLED',
      'identity.pg.user',
      'identity.orgId',
      'ports.postgres',
      'osLayerCache.resolvers',
      'identity.redis.password',
      'identity.mailpit.password',
      'lan.mode',
      'lan.bindAddress',
      'lan.datastoreAuth',
      'lan.expose',
      'telemetry.enable',
      'stack.slot',
      'stack.fleetNodeCount',
      'stack.docs.enable',
      'stackCounts.spoke',
      'spoke.watch',
      'redisAcl.enable',
      'vrrpSim.enable',
      'zoneCrypto.hubPrivateKey',
      'zoneCrypto.bridgeAtRestKey',
      'polyrepo.hub.path',
      'polyrepo.hub.url',
      'fleet.zones."sim-zone".index',
    ];
    expect(catalogued.filter((path) => knobLocation(path) === null)).toEqual([]);
  });

  it('does not classify the stripped namespace the api stopped using', () => {
    expect(knobLocation('hub.LOG_LEVEL')).toBeNull();
    expect(knobLocation('spoke.LIFECYCLE_WORKER_CONCURRENCY')).toBeNull();
  });
});

const SAMPLE: Record<string, string> = {
  'stackDefaults.hub.': 'stackDefaults.hub.LOG_LEVEL',
  'stackDefaults.spoke.': 'stackDefaults.spoke.LOG_LEVEL',
  'stackDefaults.spoke.AGENT_SSH_FORCE_REDEPLOY': 'stackDefaults.spoke.AGENT_SSH_FORCE_REDEPLOY',
  'stackDefaults.spoke.ANALYTICS_ENABLED': 'stackDefaults.spoke.ANALYTICS_ENABLED',
  'identity.': 'identity.pg.user',
  'ports.': 'ports.postgres',
  'osLayerCache.': 'osLayerCache.originHost',
  'lan.': 'lan.mode',
  'telemetry.': 'telemetry.enable',
  'stack.slot': 'stack.slot',
  'stack.fleetNodeCount': 'stack.fleetNodeCount',
  'stack.docs.': 'stack.docs.enable',
  'stackCounts.': 'stackCounts.spoke',
  'spoke.watch': 'spoke.watch',
  'redisAcl.': 'redisAcl.enable',
  'vrrpSim.': 'vrrpSim.enable',
  'zoneCrypto.': 'zoneCrypto.hubPrivateKey',
  'polyrepo.': 'polyrepo.hub.path',
  'fleet.zones': 'fleet.zones."sim-zone".bridges',
  'fleet.network': 'fleet.network.cidr',
  'fleet.defaults': 'fleet.defaults.cpus',
};

const PAGE: Record<ConfigArea, ComponentType> = {
  stack: ConfigStackPage,
  fleet: ConfigFleetPage,
  zones: ConfigZonesPage,
  advanced: ConfigAdvancedPage,
};

const treeEntry = (path: string): ConfigTreeEntry => ({
  path,
  label: path,
  group: 'Group',
  description: 'why this knob exists',
  value: 'true',
  default: 'false',
  definedIn: ['stack.local.nix'],
  secret: false,
  overridden: true,
  writable: true,
  kind: 'bool',
  choices: [],
  danger: false,
  applyClass: 'redeploy',
});

const knob = (svc: 'hub' | 'spoke', env: string) => ({
  env,
  label: `${svc} ${env}`,
  group: 'Logging',
  kind: 'text' as const,
  default: 'debug',
  path: `stackDefaults.${svc}.${env}`,
  writable: true,
});

const stackConfig: StackConfig = {
  seeded: true,
  slot: 0,
  knobs: { hub: [knob('hub', 'LOG_LEVEL')], spoke: [knob('spoke', 'LOG_LEVEL')] },
  ports: { hub: [], spoke: [] },
  servicePorts: [{ key: 'postgres', path: 'ports.postgres', group: 'Datastores', label: 'Postgres', value: 5432 }],
  values: { hub: {}, spoke: {} },
  topology: { zones: 1, bridges: 1 },
  identity: {
    pg: { user: 'brokkr', password: 'password', db: 'brokkr' },
    orgId: 'org',
    redis: { password: 'password' },
    mailpit: { password: 'password' },
  },
  osLayerCache: { originHost: 'assets.example.com', resolvers: '1.1.1.1' },
  lan: { mode: 'loopback', bindAddress: '', publicHost: '', datastoreAuth: true, expose: false },
  telemetry: { enable: false },
};

const fleetConfig: FleetConfig = {
  source: 'local',
  planes: { vm: true, baremetal: false },
  baremetal: { nics: [], arch: 'amd64', nodes: [] },
  bakedChainUrl: null,
  nodes: [],
  zones: ['sim-zone'],
  network: {
    name: 'hydraos-net',
    cidr: '192.168.200.0/24',
    bmcCidr: '192.168.105.0/24',
    domain: 'sim.local',
    dhcp: false,
    renderedNetplan: false,
  },
  tombstones: [],
  bmcDefaults: { username: 'admin', password: 'admin' },
  defaults: { cpus: 4, memory_mb: 8192, disk_gb: 60, arch: null },
};

const zonesConfig: ZonesConfig = {
  seeded: true,
  zones: [
    {
      name: 'sim-zone',
      index: 0,
      bridges: 1,
      baseDeclared: true,
      derived: {
        uuid: '00000000-0000-0000-0000-111111111111',
        ordinals: [0],
        bridges: [{ proc: 'spoke', port: 8000, grpc: 9082 }],
        nodeCount: 0,
      },
    },
  ],
  capacity: { used: 1, total: 25 },
  reservedNames: [],
  reconcile: [],
  hubReadError: null,
};

const ok = (body: unknown) => ({ status: 200, body });

function seed(): void {
  fixtures.clear();
  fixtures.set('getStackConfig', ok(stackConfig));
  fixtures.set('getConfigTree', ok({ seeded: true, entries: Object.values(SAMPLE).map(treeEntry) }));
  fixtures.set('getFleetConfig', ok(fleetConfig));
  fixtures.set('getZonesConfig', ok(zonesConfig));
  fixtures.set('getHost', ok({ os: 'linux', arch: 'amd64', passthroughSupported: true }));
  fixtures.set('listPci', ok([]));
  fixtures.set('listHostNics', ok([]));
  fixtures.set('listStackRuns', ok([]));
  fixtures.set('listStackOps', ok([]));
  fixtures.set('listMachines', ok([]));
  fixtures.set('listAppLinks', ok([]));
}

const renderPage = (Page: ComponentType) =>
  render(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(ConfigDraftProvider, null, createElement(Page)),
    ),
  );

const byId = (container: HTMLElement, id: string) => container.querySelector(`[id="${id}"]`);

describe('knob registry — every anchor it hands out exists on its page', () => {
  beforeEach(seed);
  afterEach(cleanup);

  it('names a sample path for every rule, each resolving through that rule', () => {
    expect(Object.keys(SAMPLE).sort()).toEqual([...KNOB_PREFIXES].sort());
    for (const [prefix, path] of Object.entries(SAMPLE)) {
      expect(path.startsWith(prefix), prefix).toBe(true);
      expect(knobLocation(path), prefix).not.toBeNull();
    }
  });

  it.each(Object.entries(SAMPLE))('renders the anchor of %s on its page', (_prefix, path) => {
    const where = knobLocation(path);
    if (!where) throw new Error(`${path} resolves to no page`);

    const { container } = renderPage(PAGE[where.area]);

    expect(byId(container, where.anchor), `${where.route}#${where.anchor}`).not.toBeNull();
  });

  it('links every overview row to an element its page renders', () => {
    const overview = renderPage(ConfigOverview);
    const hrefs = Array.from(overview.container.querySelectorAll('a'), (a) => a.getAttribute('href') ?? '');
    overview.unmount();

    const areaOf = new Map<string, ConfigArea>();
    for (const path of Object.values(SAMPLE)) {
      const where = knobLocation(path);
      if (where) areaOf.set(where.route, where.area);
    }

    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) {
      const [route, anchor] = href.split('#');
      const area = areaOf.get(route);
      if (!area || !anchor) throw new Error(`${href} names no page or anchor`);
      const { container, unmount } = renderPage(PAGE[area]);
      expect(byId(container, anchor), href).not.toBeNull();
      unmount();
    }
  });
});

describe('knob registry — a deep link scrolls to its target once it mounts', () => {
  const scrolled: string[] = [];

  beforeEach(() => {
    seed();
    scrolled.length = 0;
    Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
      scrolled.push(this.id);
    });
  });
  afterEach(() => {
    cleanup();
    window.location.hash = '';
  });

  it.each(['cfg-ports-postgres', 'cfg-stack-slot', 'PORTS'])('scrolls to #%s on the stack page', (id) => {
    window.location.hash = `#${id}`;

    renderPage(ConfigStackPage);

    expect(scrolled).toEqual([id]);
  });

  it('scrolls to an advanced field', () => {
    window.location.hash = `#${knobAnchor('redisAcl.enable')}`;

    renderPage(ConfigAdvancedPage);

    expect(scrolled).toEqual([knobAnchor('redisAcl.enable')]);
  });

  it('leaves the page where it is without a matching hash', () => {
    renderPage(ConfigStackPage);

    expect(scrolled).toEqual([]);
  });
});
