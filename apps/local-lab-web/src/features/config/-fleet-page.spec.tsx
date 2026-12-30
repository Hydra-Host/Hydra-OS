// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConfigDraftProvider } from '@/lib/config-draft';

import type {
  AppLink,
  ApplyPlan,
  BareMetalNode,
  FleetConfig,
  FleetNodeEffective,
  FleetPending,
  Machine,
  StackOp,
  VerifyFinding,
} from '@/contract';

const { lab } = vi.hoisted(() => ({
  lab: {
    requestedZone: undefined as string | undefined,
    cfg: undefined as { status: number; body: unknown } | undefined,
    plan: undefined as { status: number; body: unknown } | undefined,
    put: undefined as { body: unknown } | undefined,
    putOpts: undefined as { onSuccess?: (r: { body: unknown }) => void; onError?: (e: unknown) => void } | undefined,
    previewBody: undefined as unknown,
    previewOpts: undefined as { onError?: (e: unknown) => void } | undefined,
    previewPending: false,
    toastErrors: [] as string[],
    machines: new Array<Machine>(),
    machinesEnabled: undefined as boolean | undefined,
    hostOs: 'linux',
    findings: new Array<VerifyFinding>(),
    appLinks: new Array<AppLink>(),
    startBody: undefined as unknown,
    run: undefined as { status: number; body: unknown } | undefined,
    readinessRefetches: 0,
    tree: undefined as { status: number; body: unknown } | undefined,
    livePlan: undefined as { status: number; body: unknown } | undefined,
    previewResets: 0,
    runOps: [] as string[],
    runnerBusy: false,
    laneBusy: null as string | null,
  },
}));

vi.mock('@/lib/api', () => ({
  tsr: {
    getFleetConfig: { useQuery: () => ({ data: lab.cfg, dataUpdatedAt: 1, refetch: () => Promise.resolve() }) },
    getHost: {
      useQuery: () => ({
        data: { status: 200, body: { os: lab.hostOs, arch: 'amd64', passthroughSupported: true } },
      }),
    },
    listPci: { useQuery: () => ({ data: { status: 200, body: [] } }) },
    listHostNics: {
      useQuery: () => ({ data: { status: 200, body: [{ name: 'eth9', ipv4: '198.51.100.31/24', up: true }] } }),
    },
    getFleetApplyPlan: {
      useQuery: (opts: { enabled?: boolean }) => ({ data: opts.enabled ? lab.livePlan : undefined }),
    },
    getRun: {
      useQuery: (opts: { enabled?: boolean }) => ({
        data: opts.enabled ? lab.run : undefined,
        dataUpdatedAt: opts.enabled ? 5 : 0,
      }),
    },
    putFleetConfig: {
      useMutation: () => ({
        isPending: false,
        submittedAt: 0,
        data: undefined,
        mutate: (v: { body: unknown }, opts?: typeof lab.putOpts) => {
          lab.put = v;
          lab.putOpts = opts;
        },
      }),
    },
    previewFleetApplyPlan: {
      useMutation: () => ({
        isPending: lab.previewPending,
        data: lab.plan,
        reset: () => {
          lab.previewResets += 1;
        },
        mutate: (v: { body: unknown }, opts?: { onError?: (e: unknown) => void }) => {
          lab.previewBody = v.body;
          lab.previewOpts = opts;
        },
      }),
    },
    startStackRun: {
      useMutation: () => ({
        isPending: false,
        mutateAsync: (v: { body: unknown }) => {
          lab.startBody = v.body;
          return Promise.resolve({ status: 200, body: { runId: 'run-1' } });
        },
      }),
    },
    listStackOps: { useQuery: () => ({ data: { status: 200, body: STACK_OPS } }) },
    getSudoStatus: {
      useQuery: () => ({
        data: { status: 200, body: { available: true } },
        refetch: () => Promise.resolve({ data: { status: 200, body: { available: true } } }),
      }),
    },
    cacheSudo: { useMutation: () => ({ isPending: false, mutate: () => {} }) },
    baremetalPower: { useMutation: () => ({ isPending: false, mutate: () => {} }) },
    listMachines: {
      useQuery: (opts: { enabled?: boolean }) => {
        lab.machinesEnabled = opts.enabled;
        return { data: { status: 200, body: lab.machines } };
      },
    },
    getMachineBootTrail: { useQuery: () => ({ data: undefined }) },
    getFleetBootReadiness: {
      useQuery: () => ({
        data: {
          status: 200,
          body: {
            status: 'findings',
            planes: { vm: true, baremetal: true },
            findings: lab.findings,
            summary: { checked: 1, ok: 0, findings: lab.findings.length },
          },
        },
        refetch: () => {
          lab.readinessRefetches += 1;
          return Promise.resolve();
        },
      }),
    },
    listAppLinks: { useQuery: () => ({ data: { status: 200, body: lab.appLinks } }) },
    putStackConfig: { useMutation: () => ({ isPending: false, mutate: () => {} }) },
    getConfigTree: { useQuery: () => ({ data: lab.tree, refetch: () => Promise.resolve() }) },
  },
}));

vi.mock('@tanstack/react-router', () => ({
  useBlocker: () => ({ status: 'idle', proceed: () => {}, reset: () => {} }),
  useSearch: () => lab.requestedZone,
}));
vi.mock('@/lib/toast', () => ({
  useToast: () => ({
    ok: () => {},
    error: (m: string) => {
      lab.toastErrors.push(m);
    },
    info: () => {},
  }),
}));
vi.mock('@/lib/use-apply-confirm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-apply-confirm')>()),
  useApplyConfirm: () => ({
    confirmApply: () => Promise.resolve({ proceed: true, allowDataLoss: false }),
    prompt: () => Promise.resolve(false),
  }),
}));
vi.mock('@/lib/use-log-stream', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-log-stream')>()),
  useLogStream: () => ({ open: () => {}, logHtml: '', logRef: { current: null } }),
}));
vi.mock('@/lib/pending', () => ({ saveToastMessage: () => 'saved' }));
vi.mock('@/components/config/section-rail', () => ({
  SectionRail: () => null,
  scrollToSection: () => {},
}));
vi.mock('@/components/manifest-viewer', () => ({ ManifestViewer: () => null }));
vi.mock('@/lib/apply-context', () => ({
  useApplyRunner: () => ({
    runOp: (opId: string) => {
      lab.runOps.push(opId);
    },
    busy: lab.runnerBusy,
    conflict: () => lab.laneBusy,
  }),
}));

import { ConfigFleetPage } from './fleet-page';

const Providers = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    <ConfigDraftProvider>{children}</ConfigDraftProvider>
  </QueryClientProvider>
);

const STACK_OPS: StackOp[] = [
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
  {
    id: 'baremetal-uplink-prefix',
    label: 'Configure uplink prefix in hub',
    task: 'uplink',
    description: 'd',
    section: 'fleet',
    group: 'bringup',
    destructive: false,
    needsSudo: false,
    lanes: ['fleet'],
  },
];

function fleetConfig(): FleetConfig {
  return {
    source: 'local',
    planes: { vm: true, baremetal: false },
    baremetal: { nics: [], arch: 'amd64', nodes: [] },
    bakedChainUrl: null,
    nodes: [],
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
}

function vmNode(name: string, zone: string): FleetNodeEffective {
  return {
    name,
    zone,
    ipmi_mac: '52:54:00:bc:00:01',
    data_mac: '52:54:00:da:00:01',
    cpus: 4,
    memory_mb: 8192,
    disk_gb: 60,
    arch: null,
    network_type: null,
    disks: [],
    passthrough: [],
    nics: [],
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
}

function inheritingNode(name: string, zone: string): FleetNodeEffective {
  return { ...vmNode(name, zone), cpus: null, memory_mb: null, disk_gb: null };
}

function nodeCard(name: string): HTMLElement {
  const card = screen.getByDisplayValue(name).closest('div.rounded-lg');
  if (!card) throw new Error(`no node card for ${name}`);
  return card as HTMLElement;
}

function openVmFleet(nodes: FleetNodeEffective[]): void {
  lab.cfg = { status: 200, body: { ...fleetConfig(), nodes } };
  render(<ConfigFleetPage />, { wrapper: Providers });
}

function openFleet(over: Partial<FleetConfig> = {}, nodes: FleetNodeEffective[] = []): void {
  lab.cfg = { status: 200, body: { ...fleetConfig(), nodes, ...over } };
  render(<ConfigFleetPage />, { wrapper: Providers });
}

const savedBody = (): Record<string, unknown> => {
  fireEvent.click(screen.getByText('Save config'));
  const body = (lab.put as { body: Record<string, unknown> } | undefined)?.body;
  if (!body) throw new Error('nothing was submitted');
  return body;
};

function openBareMetal(): ReturnType<typeof render> {
  lab.cfg = { status: 200, body: fleetConfig() };
  return render(<ConfigFleetPage />, { wrapper: Providers });
}

function bareMetalNode(name: string): BareMetalNode {
  return {
    name,
    bmc_ip: '192.168.1.50',
    bmc_mac: 'aa:bb:cc:dd:ee:01',
    pxe_mac: 'aa:bb:cc:dd:ee:02',
    arch: null,
    system_id: null,
  };
}

function serverRefetch(view: ReturnType<typeof render>): void {
  lab.cfg = { status: 200, body: fleetConfig() };
  view.rerender(<ConfigFleetPage />);
}

beforeEach(() => {
  lab.cfg = undefined;
  lab.tree = { status: 200, body: { seeded: true, entries: [] } };
  lab.plan = undefined;
  lab.put = undefined;
  lab.putOpts = undefined;
  lab.previewBody = undefined;
  lab.previewOpts = undefined;
  lab.previewPending = false;
  lab.toastErrors = [];
  lab.machines = [];
  lab.machinesEnabled = undefined;
  lab.hostOs = 'linux';
  lab.findings = [];
  lab.appLinks = [];
  lab.startBody = undefined;
  lab.run = undefined;
  lab.readinessRefetches = 0;
  lab.livePlan = undefined;
  lab.previewResets = 0;
  lab.runOps = [];
  lab.runnerBusy = false;
  lab.laneBusy = null;
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

describe('ConfigFleetPage — the apply bar', () => {
  it('blocks saving when the config model says the devenv eval seed failed', () => {
    lab.tree = { status: 200, body: { seeded: false, entries: [] } };

    openFleet();

    expect(screen.getByText(/Saving is blocked/)).toBeTruthy();
  });

  it('says nothing about the seed while it succeeded', () => {
    openFleet();

    expect(screen.queryByText(/Saving is blocked/)).toBeNull();
  });
});

describe('ConfigFleetPage — both planes on one page', () => {
  it('renders both editors with no mode selector', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    expect(screen.queryByText('Fleet mode')).toBeNull();
    expect(screen.queryByText('Bare metal fleet')).toBeNull();
    expect(screen.getByDisplayValue('cpu-1')).toBeTruthy();
    expect(screen.getByText('Uplink NIC')).toBeTruthy();
  });

  it('explains that bare-metal mode adds no process', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    expect(screen.getByText(/Bare-metal mode adds no process/)).toBeTruthy();
  });

  it('shows the Linux note in place of the bare-metal editor on macOS', () => {
    lab.hostOs = 'darwin';
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    expect(screen.getByText('Bare-metal machines need a Linux host.')).toBeTruthy();
    expect(screen.queryByText('Uplink NIC')).toBeNull();
    expect(screen.getByDisplayValue('cpu-1')).toBeTruthy();
  });

  it('sends no mode in the PUT body', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);
    fireEvent.change(screen.getByDisplayValue('sim.local'), { target: { value: 'lab.local' } });

    const body = savedBody();

    expect(body).not.toHaveProperty('mode');
    expect(body.baremetal).toMatchObject({ nodes: [] });
  });

  it('polls bare-metal status only while a machine is saved', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);
    expect(lab.machinesEnabled).toBe(false);
    cleanup();

    openFleet({ baremetal: { nics: ['eth9'], arch: 'amd64', nodes: [bareMetalNode('rack-7')] } });
    expect(lab.machinesEnabled).toBe(true);
  });

  it('does not start polling for a row that is typed but not saved', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);
    fireEvent.click(screen.getByRole('button', { name: '+ Add server' }));

    expect(lab.machinesEnabled).toBe(false);
  });

  it('refuses a bare-metal row without an uplink NIC', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);
    fireEvent.click(screen.getByRole('button', { name: '+ Add server' }));

    fireEvent.click(screen.getByText('Save config'));

    expect(screen.getByText('select an uplink NIC')).toBeTruthy();
    expect(lab.put).toBeUndefined();
  });

  it('saves a vm roster with no machine rows without validating the bare-metal block', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);
    fireEvent.change(screen.getByDisplayValue('sim.local'), { target: { value: 'lab.local' } });

    expect(savedBody().baremetal).toMatchObject({ nics: [], nodes: [] });
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ConfigFleetPage — the VM node grid', () => {
  function filterNodes(value: string): void {
    fireEvent.change(screen.getByLabelText('Filter VMs by name or zone'), { target: { value } });
  }

  it('reports how many of the fleet the grid is showing', () => {
    openVmFleet([vmNode('cpu-1', 'sim-zone1'), vmNode('gpu-1', 'sim-zone1')]);

    expect(screen.getByText('2 of 2 VMs')).toBeTruthy();
  });

  it('narrows the grid to the VMs matching a name substring', () => {
    openVmFleet([vmNode('cpu-1', 'sim-zone1'), vmNode('gpu-1', 'sim-zone1')]);

    filterNodes('gpu');

    expect(screen.getByDisplayValue('gpu-1')).toBeTruthy();
    expect(screen.queryByDisplayValue('cpu-1')).toBeNull();
  });

  it('matches on the zone too', () => {
    openVmFleet([vmNode('cpu-1', 'sim-zone1'), vmNode('gpu-1', 'sim-zone2')]);

    filterNodes('zone2');

    expect(screen.getByDisplayValue('gpu-1')).toBeTruthy();
    expect(screen.queryByDisplayValue('cpu-1')).toBeNull();
  });

  it('edits the filtered VM rather than the one at that screen position', () => {
    openVmFleet([vmNode('cpu-1', 'sim-zone1'), vmNode('gpu-1', 'sim-zone1')]);

    filterNodes('gpu');
    fireEvent.change(screen.getByDisplayValue('gpu-1'), { target: { value: 'gpu-9' } });
    filterNodes('');

    expect(screen.getByDisplayValue('gpu-9')).toBeTruthy();
    expect(screen.getByDisplayValue('cpu-1')).toBeTruthy();
  });

  it('says so when nothing matches', () => {
    openVmFleet([vmNode('cpu-1', 'sim-zone1')]);

    filterNodes('nothing-matches-this');

    expect(screen.getByText('no VM matches the filter')).toBeTruthy();
  });

  it('collapses one VM to a summary without touching its sibling', () => {
    openVmFleet([vmNode('cpu-1', 'sim-zone1'), vmNode('gpu-1', 'sim-zone1')]);

    fireEvent.click(screen.getByRole('button', { name: 'Toggle cpu-1' }));

    expect(screen.getByText('4 vCPU · 8192 MiB · 60 GB · 0 extra disks · 192.168.200.10')).toBeTruthy();
    expect(screen.getAllByText('PCI passthrough')).toHaveLength(1);
  });

  it('shows what an inheriting node actually gets, and says it is inherited', () => {
    openVmFleet([inheritingNode('cpu-1', 'local')]);
    const card = nodeCard('cpu-1');

    expect(within(card).getAllByText('inherited').length).toBe(3);
    expect(within(card).getByDisplayValue('4')).toBeTruthy();
    expect(within(card).getByDisplayValue('8192')).toBeTruthy();
    expect(within(card).queryByRole('button', { name: 'inherit' })).toBeNull();
  });

  it('re-derives an inheriting node when the fleet default changes in the same session', () => {
    openVmFleet([inheritingNode('cpu-1', 'local')]);
    fireEvent.click(screen.getByRole('button', { name: 'Toggle cpu-1' }));
    expect(screen.getByText(/^4 vCPU · 8192 MiB · 60 GB/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('vCPUs'), { target: { value: '16' } });

    expect(screen.getByText(/^16 vCPU · 8192 MiB · 60 GB/)).toBeTruthy();
  });

  it('leaves a node that pins its own value alone when the fleet default changes', () => {
    openVmFleet([vmNode('cpu-1', 'local')]);
    fireEvent.click(screen.getByRole('button', { name: 'Toggle cpu-1' }));

    fireEvent.change(screen.getByLabelText('vCPUs'), { target: { value: '16' } });

    expect(screen.getByText(/^4 vCPU · 8192 MiB · 60 GB/)).toBeTruthy();
  });

  it('offers a way back to the fleet default once a node pins its own value', () => {
    openVmFleet([vmNode('cpu-1', 'local')]);
    const card = nodeCard('cpu-1');

    expect(within(card).getAllByRole('button', { name: 'inherit' }).length).toBe(3);
    expect(within(card).queryByText('inherited')).toBeNull();
  });

  it('expands it again', () => {
    openVmFleet([vmNode('cpu-1', 'sim-zone1')]);

    fireEvent.click(screen.getByRole('button', { name: 'Toggle cpu-1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Toggle cpu-1' }));

    expect(screen.getAllByText('PCI passthrough')).toHaveLength(1);
    expect(screen.queryByText('4 vCPU · 8192 MiB · 60 GB · 0 extra disks · 192.168.200.10')).toBeNull();
  });
});

describe('ConfigFleetPage — the network section', () => {
  it('exposes every plane field, not just the two cidrs', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    expect(screen.getByDisplayValue('hydraos-net')).toBeTruthy();
    expect(screen.getByDisplayValue('sim.local')).toBeTruthy();
    expect(screen.getByDisplayValue('192.168.200.0/24')).toBeTruthy();
    expect(screen.getByDisplayValue('192.168.105.0/24')).toBeTruthy();
  });

  it('carries an edited plane field into the saved body', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    fireEvent.change(screen.getByDisplayValue('sim.local'), { target: { value: 'lab.local' } });

    expect(savedBody().network).toMatchObject({ domain: 'lab.local' });
  });

  const cidrRefusal = 'network.cidr: 999.1.1.1/24 is not an IPv4 CIDR';

  function refuseCidr(from: string, to: string, message: string): void {
    fireEvent.change(screen.getByDisplayValue(from), { target: { value: to } });
    fireEvent.click(screen.getByText('Save config'));
    act(() => lab.putOpts?.onError?.({ status: 400, body: { error: message } }));
  }

  it('drops the save error once the field it names is edited', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);
    refuseCidr('192.168.200.0/24', '999.1.1.1/24', cidrRefusal);
    expect(screen.getByText(cidrRefusal)).toBeTruthy();

    fireEvent.change(screen.getByDisplayValue('999.1.1.1/24'), { target: { value: '192.168.233.0/24' } });

    expect(screen.queryByText(cidrRefusal)).toBeNull();
  });

  it('keeps the save error while the form still holds the refused body', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);
    refuseCidr('192.168.200.0/24', '999.1.1.1/24', cidrRefusal);

    expect(screen.getByText(cidrRefusal)).toBeTruthy();
  });

  it('shows the next refusal in place of the old one', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);
    refuseCidr('192.168.200.0/24', '999.1.1.1/24', cidrRefusal);

    refuseCidr('999.1.1.1/24', '192.168.300.0/24', 'network.cidr: 192.168.300.0/24 is not an IPv4 CIDR');

    expect(screen.queryByText(cidrRefusal)).toBeNull();
    expect(screen.getByText('network.cidr: 192.168.300.0/24 is not an IPv4 CIDR')).toBeTruthy();
  });

  it('disables rendered netplan on a multi-zone fleet and names the reason', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone'), vmNode('gpu-1', 'edge')]);

    expect(screen.getByLabelText(/rendered netplan/i)).toHaveProperty('disabled', true);
    expect(screen.getByText(/2 zones share one cidr/)).toBeTruthy();
  });

  it('disables rendered netplan while dhcp is on, because the engine refuses the pair', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    fireEvent.click(screen.getByLabelText(/^dhcp$/i));

    expect(screen.getByLabelText(/rendered netplan/i)).toHaveProperty('disabled', true);
    expect(screen.getByText(/dhcp is on/)).toBeTruthy();
  });

  it('leaves rendered netplan editable on a single-zone fleet with dhcp off', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    expect(screen.getByLabelText(/rendered netplan/i)).toHaveProperty('disabled', false);
  });
});

describe('ConfigFleetPage — removed nodes', () => {
  const overlayOnly = { name: 'cpu-3', zone: 'sim-zone', baseDeclared: false };
  const stillDeclared = { name: 'cpu-4', zone: 'sim-zone', baseDeclared: true };

  it('renders no section at all when the overlay carries no tombstone', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    expect(screen.queryByText(/^▸ Removed/)).toBeNull();
  });

  it('lists a tombstone the overlay alone declares with a way to drop it', () => {
    openFleet({ tombstones: [overlayOnly] }, [vmNode('cpu-1', 'sim-zone')]);

    expect(screen.getByText('cpu-3')).toBeTruthy();
    expect(screen.getByTitle(/drop this tombstone on save/)).toBeTruthy();
  });

  it('offers no drop for a node the base still declares, and says why', () => {
    openFleet({ tombstones: [stillDeclared] }, [vmNode('cpu-1', 'sim-zone')]);

    expect(screen.queryByTitle(/drop this tombstone on save/)).toBeNull();
    expect(screen.getByText(/the base still declares it/)).toBeTruthy();
  });

  it('sends a selected drop in the prune list', () => {
    openFleet({ tombstones: [overlayOnly] }, [vmNode('cpu-1', 'sim-zone')]);

    fireEvent.click(screen.getByTitle(/drop this tombstone on save/));

    expect(savedBody().prune).toEqual(['cpu-3']);
  });

  it('omits prune entirely when nothing is selected', () => {
    openFleet({ tombstones: [overlayOnly] }, [vmNode('cpu-1', 'sim-zone')]);

    fireEvent.change(screen.getByDisplayValue('sim.local'), { target: { value: 'lab.local' } });

    expect(savedBody().prune).toBeUndefined();
  });
});

const fleetPending = (over: Partial<FleetPending> = {}): FleetPending => ({
  inSync: false,
  severity: 'hot-appliable',
  desiredDigest: 'desired-1',
  appliedDigest: 'applied-1',
  appliedAt: 100,
  summary: { added: 0, removed: 0, changed: 1, unchanged: 0 },
  nodes: { added: [], removed: [], changed: [] },
  network: { changed: false, fields: [] },
  note: null,
  ...over,
});

const diskPlan = (): ApplyPlan => ({
  fallbackFullRebuild: false,
  reason: null,
  dataLoss: true,
  etaSec: 120,
  items: [
    { name: 'cpu-1', action: 'node-disk', reason: 'disk_gb changed', fields: ['disk_gb'], etaSec: 10, dataLoss: true },
  ],
});

const editDomain = (value: string) => fireEvent.change(screen.getByLabelText('domain'), { target: { value } });
const clickPreview = () => fireEvent.click(screen.getByRole('button', { name: 'Preview apply cost' }));

describe('ConfigFleetPage — the pre-save cost', () => {
  it('states nothing about cost until a draft is classified', () => {
    lab.plan = { status: 200, body: diskPlan() };
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    expect(screen.queryByText(/this draft:/)).toBeNull();
  });

  it('the preview button is disabled until the form is dirty', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);
    const button = screen.getByRole('button', { name: 'Preview apply cost' });

    expect(button).toHaveProperty('disabled', true);
    expect(button.getAttribute('title')).toMatch(/edit the form first/);

    editDomain('lab.local');

    expect(button).toHaveProperty('disabled', false);
    expect(button.getAttribute('title')).toMatch(/classify this draft/);
  });

  it('a preview shows its cost with a this draft: prefix and the plan items', () => {
    lab.plan = { status: 200, body: diskPlan() };
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    editDomain('lab.local');
    clickPreview();

    expect(screen.getByText(/this draft: about 2m and wipes a disk/)).toBeTruthy();
    expect(screen.getByText('If you save this draft, applying it does:')).toBeTruthy();
    expect(screen.getByText('disk_gb changed')).toBeTruthy();
    expect(screen.getByText(/node-disk/)).toBeTruthy();
    expect(lab.previewBody).toMatchObject({ network: { domain: 'lab.local' } });
  });

  it('editing the form after a preview hides the stale cost and chips', () => {
    lab.plan = { status: 200, body: diskPlan() };
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    editDomain('lab.local');
    clickPreview();
    editDomain('lab2.local');

    expect(screen.queryByText(/this draft:/)).toBeNull();
    expect(screen.queryByText(/wipes this disk/)).toBeNull();
  });

  it('a save resets the preview so the bar shows no cost', () => {
    lab.plan = { status: 200, body: diskPlan() };
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    editDomain('lab.local');
    clickPreview();
    fireEvent.click(screen.getByText('Save config'));
    act(() => lab.putOpts?.onSuccess?.({ body: { ok: true, rejected: [], pending: null } }));

    expect(lab.previewResets).toBe(1);
    expect(screen.queryByText(/this draft:/)).toBeNull();
  });

  it('an appliedDigest change invalidates the preview', () => {
    lab.plan = { status: 200, body: diskPlan() };
    lab.cfg = {
      status: 200,
      body: { ...fleetConfig(), nodes: [vmNode('cpu-1', 'sim-zone')], pending: fleetPending() },
    };
    const view = render(<ConfigFleetPage />, { wrapper: Providers });

    editDomain('lab.local');
    clickPreview();
    expect(screen.getByText(/this draft:/)).toBeTruthy();

    lab.cfg = {
      status: 200,
      body: {
        ...fleetConfig(),
        nodes: [vmNode('cpu-1', 'sim-zone')],
        pending: fleetPending({ appliedDigest: 'applied-2' }),
      },
    };
    view.rerender(<ConfigFleetPage />);

    expect(screen.queryByText(/this draft:/)).toBeNull();
  });

  it('after save the node chips read the live apply plan', () => {
    lab.livePlan = { status: 200, body: diskPlan() };
    openFleet({ pending: fleetPending() }, [vmNode('cpu-1', 'sim-zone')]);

    expect(screen.getByText(/node-disk/)).toBeTruthy();
    expect(screen.getByText(/wipes this disk/)).toBeTruthy();
  });

  it('says nothing on a node the plan reports as a noop', () => {
    lab.livePlan = {
      status: 200,
      body: {
        fallbackFullRebuild: false,
        reason: null,
        dataLoss: false,
        etaSec: 0,
        items: [{ name: 'cpu-1', action: 'noop', reason: 'unchanged', fields: [], etaSec: 0, dataLoss: false }],
      },
    };
    openFleet({ pending: fleetPending() }, [vmNode('cpu-1', 'sim-zone')]);

    expect(screen.queryByText(/applying:/)).toBeNull();
  });

  it('the network chip hides a noop verdict', () => {
    lab.livePlan = {
      status: 200,
      body: {
        fallbackFullRebuild: false,
        reason: null,
        dataLoss: false,
        etaSec: 0,
        items: [{ name: 'network', action: 'noop', reason: 'unchanged', fields: [], etaSec: 0, dataLoss: false }],
      },
    };
    openFleet({ pending: fleetPending() }, [vmNode('cpu-1', 'sim-zone')]);

    expect(screen.queryByText(/applying: noop/)).toBeNull();
  });

  it('the draft preview states that bare-metal and BMC-default edits are not classified', () => {
    lab.plan = { status: 200, body: diskPlan() };
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    editDomain('lab.local');
    clickPreview();

    expect(screen.getByText(/Bare-metal roster and BMC-default edits are not classified here/)).toBeTruthy();
    expect(screen.getByText(/the fleet row in the apply panel decides the op/)).toBeTruthy();
  });
});

describe('ConfigFleetPage — the arch default', () => {
  it('reads as the host until a default is set', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    expect(screen.getByLabelText('arch')).toHaveProperty('value', '');
  });

  it('carries a chosen arch into the saved defaults', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    fireEvent.change(screen.getByLabelText('arch'), { target: { value: 'arm64' } });

    expect(savedBody().defaults).toMatchObject({ arch: 'arm64' });
  });
});

describe('ConfigFleetPage — a fleet-config refetch while the operator edits', () => {
  it('keeps the bare-metal editor in place', () => {
    const view = openBareMetal();
    expect(screen.getByText('Uplink NIC')).toBeTruthy();

    serverRefetch(view);

    expect(screen.getByText('Uplink NIC')).toBeTruthy();
  });

  it('keeps a half-filled machine row', () => {
    const view = openBareMetal();
    fireEvent.click(screen.getByRole('button', { name: '+ Add server' }));
    fireEvent.change(screen.getByDisplayValue('metal-1'), { target: { value: 'rack-7' } });

    serverRefetch(view);

    expect(screen.getByDisplayValue('rack-7')).toBeTruthy();
  });

  it('keeps the selected uplink NIC', () => {
    const view = openBareMetal();
    fireEvent.change(screen.getByDisplayValue('— select a NIC —'), { target: { value: 'eth9' } });

    serverRefetch(view);

    expect(screen.getByDisplayValue('eth9 — 198.51.100.31/24')).toBeTruthy();
  });

  it('still hydrates from the server before any edit', () => {
    lab.cfg = { status: 200, body: fleetConfig() };
    render(<ConfigFleetPage />, { wrapper: Providers });

    expect(screen.getByText('Uplink NIC')).toBeTruthy();
  });
});

describe('ConfigFleetPage — the baked iPXE chain URL', () => {
  function openBaked(bakedChainUrl: string | null): void {
    openFleet({ baremetal: { nics: ['eth9'], arch: 'amd64', nodes: [] }, bakedChainUrl });
  }
  function openStale(): void {
    openFleet({
      baremetal: { nics: ['eth9'], arch: 'amd64', nodes: [] },
      bakedChainUrl: 'http://198.51.100.9:8080',
      pending: {
        inSync: false,
        severity: 'stale-bake',
        desiredDigest: 'sha256:x',
        appliedDigest: 'sha256:x',
        appliedAt: 1,
        summary: { added: 0, removed: 0, changed: 0, unchanged: 1 },
        nodes: { added: [], removed: [], changed: [] },
        network: { changed: false, fields: [] },
        note: 'the iPXE bake names http://198.51.100.9:8080, but this stack serves http://198.51.100.31:8080',
      },
    });
  }

  it('says no bake has run at all, and names the remedy', () => {
    openBaked(null);

    expect(screen.getByText(/no iPXE bake yet/)).toBeTruthy();
    expect(screen.getByText(/A fleet apply bakes it/)).toBeTruthy();
  });

  it('shows the baked URL with no warning once it matches the selected NIC', () => {
    openBaked('http://198.51.100.31:8080/boot.ipxe');

    expect(screen.getByText(/baked chain URL: http:\/\/198\.51\.100\.31:8080\/boot\.ipxe/)).toBeTruthy();
    expect(screen.queryByText(/no iPXE bake yet/)).toBeNull();
    expect(screen.queryByText(/stale/)).toBeNull();
  });

  it('calls the bake stale when the server says so, not by its own comparison', () => {
    openStale();

    expect(screen.getByText(/stale — a fleet apply re-bakes it/)).toBeTruthy();
    expect(screen.queryByText(/no iPXE bake yet/)).toBeNull();
  });

  it('names the fleet apply, not a Build page, as the bake remedy', () => {
    openBaked(null);
    expect(screen.queryByText(/Build → iPXE|Run Build/)).toBeNull();
    cleanup();

    openStale();
    expect(screen.queryByText(/Build → iPXE|Run Build/)).toBeNull();
  });

  it('shows no stale chip for a bake the server considers current, whatever its host', () => {
    openBaked('http://198.51.100.9:8080');

    expect(screen.getByText(/baked chain URL: http:\/\/198\.51\.100\.9:8080/)).toBeTruthy();
    expect(screen.queryByText(/stale/)).toBeNull();
  });
});

describe('ConfigFleetPage — bare-metal node status', () => {
  function bmNode(name: string): BareMetalNode {
    return {
      name,
      bmc_ip: '192.168.1.50',
      bmc_mac: 'aa:bb:cc:dd:ee:01',
      pxe_mac: 'aa:bb:cc:dd:ee:02',
      arch: null,
      system_id: null,
    };
  }

  function bmMachine(name: string): Machine {
    return {
      name,
      kind: 'baremetal',
      power: 'on',
      configured: true,
      deviceId: 'dev-1',
      bmc: { reachable: 'ok', powerState: 'On' },
    };
  }

  function openSavedNode(): void {
    openFleet({ baremetal: { nics: ['eth9'], arch: 'amd64', nodes: [bmNode('rack-7')] } });
  }

  it('shows save to probe once the config has unsaved edits', () => {
    lab.machines = [bmMachine('rack-7')];
    openSavedNode();
    expect(screen.queryByText('save to probe')).toBeNull();

    fireEvent.change(screen.getByDisplayValue('rack-7'), { target: { value: 'rack-8' } });

    expect(screen.getByText('save to probe')).toBeTruthy();
    expect(screen.queryByText('dev-1')).toBeNull();
  });

  it('renders the probe strip for a saved node the fleet lists', () => {
    lab.machines = [bmMachine('rack-7')];
    openSavedNode();

    expect(screen.getByText('on')).toBeTruthy();
    expect(screen.getByText('dev-1')).toBeTruthy();
    expect(screen.getByText('BMC answers Redfish with the saved credential')).toBeTruthy();
  });

  it('says a saved node is not probed yet when the fleet does not list it', () => {
    openSavedNode();

    expect(screen.getByText('not probed yet')).toBeTruthy();
  });

  it('asks for a bake on every node when no bake has run', () => {
    lab.machines = [bmMachine('rack-7')];
    openSavedNode();

    expect(screen.getByText('Bake iPXE for this uplink — a fleet apply bakes it')).toBeTruthy();
  });

  it('links the prefix step into the hub prefix editor through the hub-web app link', () => {
    lab.machines = [bmMachine('rack-7')];
    lab.findings = [
      {
        node: 'rack-7',
        kind: 'no-hub-device',
        healable: false,
        detail: 'PXE-104 (error): prefix is not in proxy mode',
        code: 'PXE-104',
        ref: 'p-1',
      },
    ];
    lab.appLinks = [{ id: 'hub-web', label: 'Hub', port: 5173, path: '/', ready: true, loopback: false }];
    openSavedNode();

    const link = screen.getByRole('link', { name: /aa:bb:cc:dd:ee:02/ });
    expect(link.getAttribute('href')).toBe('http://localhost:5173/ipam/prefixes/p-1/edit');
  });

  it('names the uplink cidr of the selected nic in the prefix step', () => {
    lab.machines = [bmMachine('rack-7')];
    openSavedNode();

    expect(screen.getByText(/containing 198\.51\.100\.31\/24 to DHCP mode PROXY/)).toBeTruthy();
  });

  it('starts baremetal-uplink-prefix from the checklist and refetches readiness when the run ends', async () => {
    lab.machines = [bmMachine('rack-7')];
    lab.findings = [
      {
        node: 'rack-7',
        kind: 'no-hub-device',
        healable: false,
        detail: 'PXE-102 (error): no prefix contains the uplink',
        code: 'PXE-102',
        ref: null,
      },
    ];
    lab.run = {
      status: 200,
      body: {
        runId: 'run-1',
        section: 'stack',
        opId: 'baremetal-uplink-prefix',
        label: 'baremetal-uplink-prefix',
        status: 'passed',
        startedAt: 1,
        exitCode: 0,
      },
    };
    openSavedNode();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Configure in hub' }));
    });

    await vi.waitFor(() =>
      expect(lab.startBody).toEqual({
        opId: 'baremetal-uplink-prefix',
        allowDataLoss: false,
        force: false,
        confirmDestructive: false,
      }),
    );
    await vi.waitFor(() => expect(lab.readinessRefetches).toBe(1));
  });
});

const resetButton = () => screen.getByRole('button', { name: 'Rebuild fleet ⚠' });

describe('ConfigFleetPage — the Advanced fleet reset', () => {
  it('the Advanced disclosure runs fleet-rebuild through the shared apply runner', () => {
    openFleet();

    expect(screen.getByText('Advanced: reset the fleet').closest('details')).toBeTruthy();
    fireEvent.click(resetButton());

    expect(lab.runOps).toEqual(['fleet-rebuild']);
    expect(lab.startBody).toBeUndefined();
  });

  it('Advanced Rebuild fleet is disabled while dirty / on planes-change / while a fleet-lane op runs, with a title naming why', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);
    fireEvent.change(screen.getByLabelText('domain'), { target: { value: 'lab.local' } });
    expect([resetButton().hasAttribute('disabled'), resetButton().getAttribute('title')]).toEqual([true, 'save first']);
    cleanup();

    openFleet({ pending: fleetPending({ severity: 'planes-change' }) });
    expect([resetButton().hasAttribute('disabled'), resetButton().getAttribute('title')]).toEqual([
      true,
      'apply the pending fleet plane change first',
    ]);
    cleanup();

    lab.laneBusy = 'fleet-apply';
    openFleet();
    expect([resetButton().hasAttribute('disabled'), resetButton().getAttribute('title')]).toEqual([
      true,
      'fleet-apply is running',
    ]);
  });

  it('the reset copy names the skipped iPXE re-bake and bare-metal steps', () => {
    openFleet();

    expect(screen.getByText(/It skips the iPXE re-bake and the bare-metal steps/)).toBeTruthy();
    expect(screen.getByText(/It ignores the apply plan/)).toBeTruthy();
  });

  it('the page no longer renders a pending banner or a Rebuild fleet button outside Advanced', () => {
    openFleet({ pending: fleetPending() });

    expect(screen.queryByText(/not yet applied/)).toBeNull();
    const rebuilds = screen.getAllByRole('button', { name: /Rebuild fleet/ });
    expect(rebuilds).toHaveLength(1);
    expect(rebuilds[0].closest('details')).toBeTruthy();
  });

  it("the help copy points at the apply panel's fleet row", () => {
    openFleet();

    expect(screen.getByText(/The fleet row in the apply panel at the top of \/config applies it\./)).toBeTruthy();
  });

  it('the applies on Rebuild hints are unchanged', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    expect(screen.getByLabelText('Default VM BMC username').getAttribute('title')).toBe(
      'Default IPMI/Redfish username — applies on Rebuild / re-seed.',
    );
    expect(screen.getByLabelText('Default VM BMC password').getAttribute('title')).toBe(
      'Default IPMI/Redfish password — applies on Rebuild / re-seed.',
    );
    expect(screen.getByText('applies on Rebuild')).toBeTruthy();
    expect(screen.getByLabelText('VM zone').getAttribute('title')).toBe(
      'Zone this VM belongs to (Hub Zone.name). Changing it is an identity change, so Save → Rebuild nukes and rebuilds every VM, not just this one',
    );
    expect(screen.getByTitle('Remove this VM from the fleet (applies on Save → Rebuild)')).toBeTruthy();
    expect(
      screen.getByTitle(/Static BMC-plane IP .* Applies on Rebuild \(ipmi_sim and sushy rebind to it\)/),
    ).toBeTruthy();
  });
});

describe('ConfigFleetPage — the fleet editor names the file it writes', () => {
  it('tells the operator the save target is stack.local.nix', () => {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);

    expect(screen.getByText('stack.local.nix')).toBeTruthy();
  });

  it('surfaces a toast when the draft classification is refused', () => {
    openVmFleet([vmNode('cpu-1', 'sim-zone')]);

    editDomain('lab.local');
    clickPreview();
    lab.previewOpts?.onError?.(new Error('boom'));

    expect(lab.toastErrors.join(' ')).toMatch(/could not classify this draft/i);
  });

  it('refuses a second classification while one is still in flight, and says so', () => {
    lab.previewPending = true;
    openVmFleet([vmNode('cpu-1', 'sim-zone')]);
    editDomain('lab.local');

    const button = screen.getByTitle(/classify this draft/i);
    expect(button).toHaveProperty('disabled', true);
    expect(button.textContent).toMatch(/checking/i);
  });
});

describe('ConfigFleetPage — a node card states its zone cost and can be linked to', () => {
  it('names the fleet-wide rebuild a zone change causes, not just this VM', () => {
    openVmFleet([vmNode('cpu-1', 'sim-zone')]);

    const select = screen.getByTitle(/identity change/i);

    expect(select.title).toMatch(/every VM/i);
  });

  it('anchors the card on the node name so a zone can link to it', () => {
    openVmFleet([vmNode('cpu-1', 'sim-zone')]);

    expect(document.getElementById('node-cpu-1')).not.toBeNull();
  });
});

describe('ConfigFleetPage — the overlay it names is the one it writes', () => {
  it('names stack.local.nix, not the retired fleet.local.yml', () => {
    render(<ConfigFleetPage />, { wrapper: Providers });

    expect(screen.getByText(/stack\.local\.nix/)).toBeTruthy();
    expect(screen.queryByText(/fleet\.local\.yml/)).toBeNull();
  });
});

describe('ConfigFleetPage — a zone can hand over which zone to add into', () => {
  it('adds the node into the zone the link named, not the first declared one', () => {
    lab.requestedZone = 'edge-zone';
    openFleet({ zones: ['local', 'edge-zone'] }, []);

    fireEvent.click(screen.getByText('+ Add VM'));

    expect(screen.getByDisplayValue('edge-zone')).toBeTruthy();
  });

  it('falls back to the first declared zone when no link named one', () => {
    lab.requestedZone = undefined;
    openFleet({ zones: ['local', 'edge-zone'] }, []);

    fireEvent.click(screen.getByText('+ Add VM'));

    expect(screen.getByDisplayValue('local')).toBeTruthy();
  });
});

describe('ConfigFleetPage — the node grid is grouped by zone', () => {
  it('heads each declared zone with the VMs it holds', () => {
    openFleet({ zones: ['local', 'edge-zone'] }, [vmNode('cpu-1', 'local')]);

    expect(screen.getByText('1 VM')).toBeTruthy();
    expect(screen.getByText('no VMs yet')).toBeTruthy();
  });

  it('flags a zone nothing declares rather than hiding its VMs', () => {
    openFleet({ zones: ['local'] }, [vmNode('orphan-1', 'gone-zone')]);

    expect(screen.getByText(/no zone declares this/)).toBeTruthy();
    expect(screen.getByDisplayValue('orphan-1')).toBeTruthy();
  });
});

describe('ConfigFleetPage — a filtered zone is not an empty zone', () => {
  it('keeps the real total in the heading when the filter hides some of a zone', () => {
    openFleet({ zones: ['local'] }, [vmNode('cpu-1', 'local'), vmNode('gpu-1', 'local')]);

    fireEvent.change(screen.getByLabelText('Filter VMs by name or zone'), { target: { value: 'cpu' } });

    expect(screen.getByText('1 of 2 shown')).toBeTruthy();
    expect(screen.queryByText('no VMs yet')).toBeNull();
  });

  it('says a zone is hidden by the filter rather than reporting it holds nothing', () => {
    openFleet({ zones: ['local', 'edge-zone'] }, [vmNode('cpu-1', 'local'), vmNode('gpu-1', 'edge-zone')]);

    fireEvent.change(screen.getByLabelText('Filter VMs by name or zone'), { target: { value: 'cpu' } });

    expect(screen.getByText('every VM here is hidden by the filter')).toBeTruthy();
    expect(screen.queryByText('no VMs yet')).toBeNull();
  });
});

describe('ConfigFleetPage — a save the overlay only partly wrote', () => {
  function saveThenServerSays(rejected: unknown[]): void {
    openFleet({}, [vmNode('cpu-1', 'sim-zone')]);
    fireEvent.change(screen.getByDisplayValue('sim.local'), { target: { value: 'lab.local' } });
    fireEvent.click(screen.getByText('Save config'));
    act(() => {
      lab.putOpts?.onSuccess?.({ body: { ok: true, pending: null, rejected } });
    });
  }

  it('names a pinned key rather than answering a bare ok', () => {
    saveThenServerSays([{ path: 'fleet.autoStart', reason: 'pinned', detail: 'BROKKR_FLEET_AUTOSTART' }]);

    expect(screen.getByText('Not written:')).toBeTruthy();
    expect(screen.getByText('fleet.autoStart — pinned (BROKKR_FLEET_AUTOSTART)')).toBeTruthy();
  });

  it('names a removed node the overlay kept as a tombstone', () => {
    saveThenServerSays([{ path: 'fleet.nodes.cpu-3', reason: 'tombstoned' }]);

    expect(screen.getByText('fleet.nodes.cpu-3 — tombstoned')).toBeTruthy();
  });

  it('shows nothing when the whole request landed', () => {
    saveThenServerSays([]);

    expect(screen.queryByText('Not written:')).toBeNull();
  });
});
