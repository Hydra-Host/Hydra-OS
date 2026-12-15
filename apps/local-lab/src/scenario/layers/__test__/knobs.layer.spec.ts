import { describe, expect, it, vi } from 'vitest';

import type { ApplyAction, ConfigTreeEntry } from '../../../contract';
import { BundleError } from '../../bundle/bundle-codec';
import type { LayerApplyContext } from '../baseline-layer';
import { actionsFor, type KnobPort, KnobsLayer, OverlayKnobPort } from '../knobs.layer';
import { PinsLayer } from '../pins.layer';

const entry = (path: string, value: string | null, extra: Partial<ConfigTreeEntry> = {}): ConfigTreeEntry => ({
  path,
  label: path,
  group: 'g',
  description: 'd',
  value,
  default: null,
  overridden: value !== null,
  writable: true,
  kind: 'text',
  choices: [],
  danger: false,
  applyClass: 'reload-hub',
  definedIn: [],
  secret: false,
  portable: true,
  ...extra,
});

function port(entries: ConfigTreeEntry[]): KnobPort & { writes: Record<string, string | null>[] } {
  const writes: Record<string, string | null>[] = [];
  return {
    writes,
    tree: () => entries,
    set: async (set) => {
      writes.push(set);
      for (const [path, value] of Object.entries(set)) {
        const e = entries.find((x) => x.path === path);
        if (e) e.value = value;
      }
    },
    ports: () => [3000, 20517],
    checkoutPath: () => '/home/dev/boss',
  };
}

const ctx = (applied: ApplyAction[]): LayerApplyContext => ({
  scenarioRunId: 'r',
  bundle: { id: 'unit', digest: 'd' },
  reset: 'soft',
  allowDataLoss: false,
  baseline: {},
  emit: () => undefined,
  runStackOp: async () => undefined,
  recordRun: () => undefined,
  applyAction: async (a) => {
    applied.push(a);
  },
});

describe('KnobsLayer', () => {
  it('captures overridden portable knobs and says why it left others out', async () => {
    const layer = new KnobsLayer(
      port([
        entry('telemetry.enable', 'true'),
        entry('identity.pg.password', '***', { secret: true }),
        entry('ports.redis', '6380', { portable: false }),
        entry('stackDefaults.hub.PUBLIC_URL', 'http://127.0.0.1:20517'),
        entry('stackDefaults.spoke.REPO', '/home/dev/boss/apps/zctrl'),
        entry('fleet.autoStart', null),
      ]),
    );
    const captured = await layer.capture({ markId: null, changeIds: [] });
    expect(captured.available).toBe(true);
    expect(captured.doc).toEqual({
      apiVersion: 'hydraos.scenario/v1',
      kind: 'StackKnobs',
      set: { 'telemetry.enable': 'true' },
    });
    expect(captured.excluded.map((e) => e.reason)).toEqual([
      'secret',
      'slot- or host-specific',
      'embeds a slot port',
      'embeds the checkout path',
    ]);
  });

  it('leaves the paths the pins layer owns out of the capture', async () => {
    const layer = new KnobsLayer(
      port([entry('telemetry.enable', 'true'), entry('stackDefaults.spoke.BROKKR_LIVE_VERSION', 'latest-dev')]),
    );
    const captured = await layer.capture({ markId: null, changeIds: [] });
    expect(captured.doc).toEqual({
      apiVersion: 'hydraos.scenario/v1',
      kind: 'StackKnobs',
      set: { 'telemetry.enable': 'true' },
    });
    expect(captured.excluded).toEqual([]);
  });

  it('refuses a path the pins layer owns', async () => {
    const p = port([entry('stackDefaults.spoke.BROKKR_LIVE_VERSION', '1.2.3')]);
    const layer = new KnobsLayer(p);
    const desired = {
      apiVersion: 'hydraos.scenario/v1',
      kind: 'StackKnobs',
      set: { 'stackDefaults.spoke.BROKKR_LIVE_VERSION': '1.2.4' },
    };
    await expect(layer.plan(desired)).rejects.toThrow("'stackDefaults.spoke.BROKKR_LIVE_VERSION' belongs to the pins layer");
    await expect(layer.apply(desired, ctx([]))).rejects.toThrow('belongs to the pins layer');
    expect(p.writes).toEqual([]);
  });

  it('plans, applies with one hub reload and one spoke reload, and verifies', async () => {
    const p = port([
      entry('telemetry.enable', 'false'),
      entry('stackDefaults.spoke.LOG_LEVEL', 'info', { applyClass: 'reload-spoke' }),
    ]);
    const layer = new KnobsLayer(p);
    const desired = {
      apiVersion: 'hydraos.scenario/v1',
      kind: 'StackKnobs',
      set: { 'telemetry.enable': 'true', 'stackDefaults.spoke.LOG_LEVEL': 'debug' },
    };
    expect((await layer.plan(desired))?.details).toEqual([
      'telemetry.enable: false → true',
      'stackDefaults.spoke.LOG_LEVEL: info → debug',
    ]);
    const applied: ApplyAction[] = [];
    await layer.apply(desired, ctx(applied));
    expect(applied).toEqual([
      { kind: 'reload', group: 'hub' },
      { kind: 'reload', group: 'spoke' },
    ]);
    await expect(layer.verify(desired)).resolves.toEqual([]);
  });

  it('writes and prices only the paths whose value changes', async () => {
    const p = port([
      entry('telemetry.enable', 'false'),
      entry('stackDefaults.spoke.LOG_LEVEL', 'debug', { applyClass: 'datastore-reset' }),
    ]);
    const applied: ApplyAction[] = [];
    await new KnobsLayer(p).apply(
      {
        apiVersion: 'hydraos.scenario/v1',
        kind: 'StackKnobs',
        set: { 'telemetry.enable': 'true', 'stackDefaults.spoke.LOG_LEVEL': 'debug' },
      },
      ctx(applied),
    );
    expect(p.writes).toEqual([{ 'telemetry.enable': 'true' }]);
    expect(applied).toEqual([{ kind: 'reload', group: 'hub' }]);
  });

  it('writes and runs nothing when no path changes', async () => {
    const p = port([entry('telemetry.enable', 'true', { applyClass: 'datastore-reset' })]);
    const applied: ApplyAction[] = [];
    await new KnobsLayer(p).apply(
      { apiVersion: 'hydraos.scenario/v1', kind: 'StackKnobs', set: { 'telemetry.enable': 'true' } },
      ctx(applied),
    );
    expect(p.writes).toEqual([]);
    expect(applied).toEqual([]);
  });

  it('plans data loss for a knob whose apply runs a destructive stack op', async () => {
    const p = port([
      entry('telemetry.enable', 'false'),
      entry('stackDefaults.spoke.LOG_LEVEL', 'info', { applyClass: 'datastore-reset' }),
    ]);
    const layer = new KnobsLayer(p);
    const knobs = (set: Record<string, string>) => ({ apiVersion: 'hydraos.scenario/v1', kind: 'StackKnobs', set });
    expect((await layer.plan(knobs({ 'telemetry.enable': 'true' })))?.dataLoss).toBe(false);
    expect(
      (await layer.plan(knobs({ 'telemetry.enable': 'true', 'stackDefaults.spoke.LOG_LEVEL': 'debug' })))?.dataLoss,
    ).toBe(true);
  });

  it('refuses a path that is not portable', async () => {
    const layer = new KnobsLayer(port([entry('lan.mode', 'loopback', { portable: false })]));
    await expect(
      layer.apply({ apiVersion: 'hydraos.scenario/v1', kind: 'StackKnobs', set: { 'lan.mode': 'direct' } }, ctx([])),
    ).rejects.toThrow("'lan.mode' is slot- or host-specific");
  });

  it('refuses a secret path as a secret, not as a slot- or host-specific one', async () => {
    const layer = new KnobsLayer(port([entry('hub.apiKey', '***', { secret: true, portable: false })]));
    await expect(
      layer.apply({ apiVersion: 'hydraos.scenario/v1', kind: 'StackKnobs', set: { 'hub.apiKey': 'sk' } }, ctx([])),
    ).rejects.toThrow("'hub.apiKey' is a secret, which a bundle cannot carry");
  });

  it('renders an integer and a boolean knob value as text', async () => {
    const p = port([
      entry('stackDefaults.spoke.LIFECYCLE_WORKER_CONCURRENCY', '4'),
      entry('telemetry.enable', 'false'),
    ]);
    const layer = new KnobsLayer(p);
    const desired = {
      apiVersion: 'hydraos.scenario/v1',
      kind: 'StackKnobs',
      set: { 'stackDefaults.spoke.LIFECYCLE_WORKER_CONCURRENCY': 5, 'telemetry.enable': true },
    };
    expect((await layer.plan(desired))?.details).toEqual([
      'stackDefaults.spoke.LIFECYCLE_WORKER_CONCURRENCY: 4 → 5',
      'telemetry.enable: false → true',
    ]);
    await layer.apply(desired, ctx([]));
    expect(p.writes).toEqual([{ 'stackDefaults.spoke.LIFECYCLE_WORKER_CONCURRENCY': '5', 'telemetry.enable': 'true' }]);
  });

  it('refuses an object or a list as a knob value and names the rule', async () => {
    const layer = new KnobsLayer(port([entry('telemetry.enable', 'false')]));
    for (const value of [{ on: true }, ['true']])
      await expect(
        layer.plan({ apiVersion: 'hydraos.scenario/v1', kind: 'StackKnobs', set: { 'telemetry.enable': value } }),
      ).rejects.toThrow('a knob value is a string, a number or a boolean');
  });

  it('reports each path a bundle cannot set as a failing preflight item instead of throwing', async () => {
    const layer = new KnobsLayer(
      port([
        entry('telemetry.enable', 'false'),
        entry('identity.pg.password', '***', { secret: true }),
        entry('lan.mode', 'loopback', { portable: false }),
        entry('stackDefaults.spoke.BROKKR_LIVE_VERSION', '1.2.3'),
      ]),
    );
    const items = await layer.checks({
      apiVersion: 'hydraos.scenario/v1',
      kind: 'StackKnobs',
      set: {
        'telemetry.enable': 'true',
        'identity.pg.password': 'x',
        'lan.mode': 'direct',
        'stackDefaults.spoke.BROKKR_LIVE_VERSION': '1.2.4',
        'ports.nope': '1',
      },
    });
    expect(items.map((i) => [i.id, i.status, i.detail])).toEqual([
      ['knobs:identity.pg.password', 'fail', "'identity.pg.password' is a secret, which a bundle cannot carry"],
      ['knobs:lan.mode', 'fail', "'lan.mode' is slot- or host-specific"],
      ['knobs:stackDefaults.spoke.BROKKR_LIVE_VERSION', 'fail', "'stackDefaults.spoke.BROKKR_LIVE_VERSION' belongs to the pins layer"],
      ['knobs:ports.nope', 'fail', "knob path 'ports.nope' does not exist on this checkout"],
    ]);
  });

  it('refuses a knobs or pins document of another apiversion and names the accepted one', async () => {
    const p = port([entry('stackDefaults.spoke.BROKKR_LIVE_VERSION', '1.2.3')]);
    await expect(
      new KnobsLayer(p).plan({ apiVersion: 'hydraos.scenario/v2', kind: 'StackKnobs', set: {} }),
    ).rejects.toThrow('unsupported apiVersion hydraos.scenario/v2 for StackKnobs; this lab accepts hydraos.scenario/v1');
    await expect(new PinsLayer(p).plan({ apiVersion: 'hydraos.scenario/v2', kind: 'Pins', set: {} })).rejects.toThrow(
      BundleError,
    );
  });

  it('writes through the overlay as the scenario run that applies the layer', async () => {
    const setStackConfig = vi.fn(async () => ({ applied: [], rejected: [] }));
    const overlay = { configTree: () => ({ seeded: true, entries: [entry('telemetry.enable', 'false')] }), setStackConfig };
    await new KnobsLayer(new OverlayKnobPort(overlay)).apply(
      { apiVersion: 'hydraos.scenario/v1', kind: 'StackKnobs', set: { 'telemetry.enable': 'true' } },
      ctx([]),
    );
    expect(setStackConfig).toHaveBeenCalledWith({ entries: { 'telemetry.enable': 'true' } }, 'r');
  });

  it('snapshots the prior values of the paths it will change and restores them', async () => {
    const p = port([entry('telemetry.enable', null)]);
    const layer = new KnobsLayer(p);
    const desired = { apiVersion: 'hydraos.scenario/v1', kind: 'StackKnobs', set: { 'telemetry.enable': 'true' } };
    const snap = await layer.snapshot(desired);
    await layer.apply(desired, ctx([]));
    await layer.restore(snap, ctx([]));
    expect(p.writes.at(-1)).toEqual({ 'telemetry.enable': null });
  });
});

describe('PinsLayer', () => {
  const LIVE = 'stackDefaults.spoke.BROKKR_LIVE_VERSION';
  const pins = (set: Record<string, string>) => ({ apiVersion: 'hydraos.scenario/v1', kind: 'Pins', set });

  it('captures a concrete version, excludes a moving alias and skips an unset pin', async () => {
    const concrete = await new PinsLayer(port([entry(LIVE, '1.2.3')])).capture();
    const alias = await new PinsLayer(port([entry(LIVE, 'latest-dev')])).capture();
    const unset = await new PinsLayer(port([entry(LIVE, null)])).capture();

    expect(concrete).toMatchObject({ doc: pins({ [LIVE]: '1.2.3' }), excluded: [] });
    expect(alias).toMatchObject({
      doc: pins({}),
      excluded: [{ path: LIVE, reason: "moving alias 'latest-dev'; set a concrete version to pin it" }],
    });
    expect(unset).toMatchObject({ doc: pins({}), excluded: [] });
  });

  it('snapshots an unset pin as null and restores it by clearing the pin', async () => {
    const p = port([entry(LIVE, null)]);
    const layer = new PinsLayer(p);
    const desired = pins({ [LIVE]: '1.2.3' });
    const snap = await layer.snapshot(desired);
    await layer.apply(desired, ctx([]));
    await layer.restore(snap, ctx([]));

    expect(snap).toEqual({ apiVersion: 'hydraos.scenario/v1', kind: 'Pins', set: { [LIVE]: null } });
    expect(p.writes).toEqual([{ [LIVE]: '1.2.3' }, { [LIVE]: null }]);
  });

  it('renders a boolean pin as text and refuses an object with the named rule', async () => {
    const p = port([entry(LIVE, null)]);
    const layer = new PinsLayer(p);
    await layer.apply({ apiVersion: 'hydraos.scenario/v1', kind: 'Pins', set: { [LIVE]: true } }, ctx([]));
    expect(p.writes).toEqual([{ [LIVE]: 'true' }]);
    await expect(
      layer.plan({ apiVersion: 'hydraos.scenario/v1', kind: 'Pins', set: { [LIVE]: { version: '1.2.3' } } }),
    ).rejects.toThrow('a knob value is a string, a number or a boolean');
  });

  it('refuses to restore a snapshot that another layer wrote', async () => {
    const p = port([entry('telemetry.enable', 'true')]);
    const knobsSnapshot = { apiVersion: 'hydraos.scenario/v1', kind: 'StackKnobs', set: { 'telemetry.enable': null } };

    await expect(new PinsLayer(p).restore(knobsSnapshot, ctx([]))).rejects.toThrow(/"expected": "Pins"/);
    expect(p.writes).toEqual([]);
  });

  it('refuses a pins document that sets a knob path the pins layer does not own', async () => {
    const p = port([entry('telemetry.enable', 'false')]);
    const layer = new PinsLayer(p);
    const desired = pins({ 'telemetry.enable': 'true' });

    await expect(layer.plan(desired)).rejects.toThrow(/'telemetry\.enable' is not a pin/);
    await expect(layer.apply(desired, ctx([]))).rejects.toThrow(/'telemetry\.enable' is not a pin/);
    expect(p.writes).toEqual([]);
  });
});

describe('actionsFor', () => {
  it('runs a fleet op and a redeploy, never a reinit, when both are outstanding', () => {
    expect(actionsFor(['fleet-op', 'redeploy'])).toEqual([{ kind: 'redeploy' }, { kind: 'stack-op', opId: 'fleet-apply' }]);
  });

  it('runs nothing for inert paths', () => {
    expect(actionsFor(['inert', 'auto'])).toEqual([]);
  });

  it('treats a path with no apply class as a redeploy', () => {
    expect(actionsFor([null])).toEqual([{ kind: 'redeploy' }]);
  });
});
