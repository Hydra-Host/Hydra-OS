// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, type RenderResult } from '@testing-library/react';
import axe from 'axe-core';
import type { ComponentType, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  BareMetalNode,
  ConfigTreeEntry,
  FleetConfig,
  FleetNodeEffective,
  Run,
  StackConfig,
  StackOp,
  TestScenario,
} from '@/contract';

const { fixtures } = vi.hoisted(() => ({ fixtures: new Map<string, unknown>() }));

vi.mock('@/lib/api', () => {
  const endpoint = (name: string) => ({
    useQuery: () => ({
      data: fixtures.get(name),
      dataUpdatedAt: 1,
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
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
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
vi.mock('@/lib/use-test-runs', () => ({
  useTestRuns: () => ({ data: fixtures.get('testRuns'), refetch: () => Promise.resolve() }),
}));
vi.mock('@/components/config/section-rail', () => ({ SectionRail: () => null, scrollToSection: () => {} }));
vi.mock('@/components/manifest-viewer', () => ({ ManifestViewer: () => null }));
vi.mock('@/components/pending-banner', () => ({ PendingBanner: () => null }));
vi.mock('@/components/timeline-panel', () => ({ TimelinePanel: () => null }));

import { ConfigAdvancedPage } from '@/features/config/advanced-page';
import { ConfigFleetPage } from '@/features/config/fleet-page';
import { ConfigStackPage } from '@/features/config/stack-page';
import { ConfigDraftProvider } from '@/lib/config-draft';
import { ResultsPage } from '@/routes/results';
import { TestingPage } from '@/routes/testing';

const ok = (body: unknown) => ({ status: 200, body });

const entry = (over: Partial<ConfigTreeEntry> & { path: string }): ConfigTreeEntry => ({
  label: 'Per-zone Redis ACLs',
  group: 'Datastores',
  description: 'why this knob exists',
  value: 'true',
  default: 'false',
  definedIn: [],
  secret: false,
  overridden: true,
  writable: true,
  kind: 'bool',
  choices: [],
  danger: false,
  applyClass: 'redeploy',
  ...over,
});

const stackConfig: StackConfig = {
  seeded: true,
  slot: 0,
  knobs: {
    hub: [
      {
        env: 'LOG_LEVEL',
        label: 'Log level',
        group: 'Logging',
        kind: 'select',
        default: 'debug',
        options: ['debug', 'info', 'warn'],
        path: 'stackDefaults.hub.LOG_LEVEL',
        writable: true,
      },
    ],
    spoke: [],
  },
  ports: { hub: [], spoke: [] },
  servicePorts: [
    { key: 'postgres', path: 'ports.postgres', group: 'Datastores', label: 'Postgres', value: 5432 },
    { key: 'lab', path: 'ports.lab', group: 'Control center', label: 'Lab', value: 3002, readOnly: true },
  ],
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

const vmNode: FleetNodeEffective = {
  name: 'cpu-1',
  zone: 'local',
  ipmi_mac: '52:54:00:bc:00:01',
  data_mac: '52:54:00:da:00:01',
  cpus: 4,
  memory_mb: 8192,
  disk_gb: 60,
  arch: null,
  network_type: null,
  disks: [{ size_gb: 40, type: 'ssd' }],
  passthrough: [],
  nics: [{ mac: '52:54:00:da:00:02', model: 'virtio', mtu: null, link: 'up' }],
  data_mtu: null,
  ip: null,
  bmc_ip: null,
  bmc: null,
  effective_ip: null,
  effective_bmc_ip: null,
  effective_cpus: 4,
  effective_memory_mb: 8192,
  effective_disk_gb: 60,
};

const bareMetalNode: BareMetalNode = {
  name: 'bm-1',
  bmc_ip: '192.168.1.50',
  bmc_mac: 'aa:bb:cc:dd:ee:01',
  pxe_mac: 'aa:bb:cc:dd:ee:02',
  arch: null,
  system_id: null,
};

const fleetConfig: FleetConfig = {
  source: 'local',
  planes: { vm: true, baremetal: true },
  baremetal: { nics: [], arch: 'amd64', nodes: [bareMetalNode] },
  bakedChainUrl: null,
  nodes: [vmNode],
  zones: ['local'],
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

const fleetOps: StackOp[] = [
  {
    id: 'fleet-rebuild',
    label: 'Fleet rebuild',
    task: 'nuke + seed + up',
    description: 'd',
    section: 'fleet',
    group: 'destructive',
    destructive: true,
    needsSudo: true,
    lanes: ['fleet'],
  },
];

const scenario: TestScenario = {
  id: 'lifecycle',
  label: 'Lifecycle',
  description: 'provision then deprovision',
  pinNode: true,
  destructive: true,
};

const run: Run = {
  runId: 'run-a',
  section: 'test',
  opId: 'smoke',
  label: 'smoke run-a',
  status: 'passed',
  startedAt: 1,
  finishedAt: 2,
  exitCode: 0,
  nodeIndex: null,
  origin: null,
  hasLog: false,
  hasResult: false,
};

function seed(): void {
  fixtures.clear();
  fixtures.set('getStackConfig', ok(stackConfig));
  fixtures.set('getConfigTree', ok({ seeded: true, entries: [entry({ path: 'redisAcl.enable' })] }));
  fixtures.set('getFleetConfig', ok(fleetConfig));
  fixtures.set('getHost', ok({ os: 'linux', arch: 'amd64', passthroughSupported: true }));
  fixtures.set('listPci', ok([]));
  fixtures.set('listHostNics', ok([{ name: 'eth9', ipv4: '198.51.100.31/24', up: true }]));
  fixtures.set('listStackRuns', ok([]));
  fixtures.set('listStackOps', ok(fleetOps));
  fixtures.set('getSudoStatus', ok({ available: true }));
  fixtures.set('listMachines', ok([]));
  fixtures.set('listAppLinks', ok([]));
  fixtures.set('listTests', ok([scenario]));
  fixtures.set('testRuns', ok([run]));
}

function renderPage(Page: ComponentType): RenderResult {
  seed();
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <ConfigDraftProvider>
        <Page />
      </ConfigDraftProvider>
    </QueryClientProvider>,
  );
}

async function violations(view: RenderResult): Promise<string[]> {
  const result = await axe.run(view.container, { rules: { 'color-contrast': { enabled: false } } });
  return result.violations.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.target.join(' ')}`));
}

afterEach(cleanup);

describe('page accessibility', () => {
  it.each<[string, ComponentType, string]>([
    ['/config/stack', ConfigStackPage, 'Log level'],
    ['/config/fleet', ConfigFleetPage, 'Default BMC creds'],
    ['/config/advanced', ConfigAdvancedPage, 'Per-zone Redis ACLs'],
    ['/testing', TestingPage, 'Lifecycle'],
    ['/results', ResultsPage, 'smoke run-a'],
  ])('%s has no axe violations', async (_path, Page, rendered) => {
    const view = renderPage(Page);

    expect(view.getAllByText(rendered).length).toBeGreaterThan(0);
    expect(await violations(view)).toEqual([]);
  });
});
