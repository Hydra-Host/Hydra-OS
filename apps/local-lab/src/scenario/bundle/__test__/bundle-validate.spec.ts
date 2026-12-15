import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { BASELINE_FILES, BASELINE_LAYER_ORDER, type BaselineLayerId, PUBLIC_STEP_SPECS } from '../../../contract';
import { readBundle } from '../bundle-codec';
import { validateBundle, type ValidateContext } from '../bundle-validate';
import { knobEntry, writeMinimalBundle } from './bundle-fixture';

const KNOBS = [knobEntry('telemetry.enable'), knobEntry('netris.air.token', { secret: true })];

const ctx: ValidateContext = {
  stepSpecs: PUBLIC_STEP_SPECS,
  knob: (path) => KNOBS.find((k) => k.path === path),
  routeExists: (base, route) => base === 'lab' && route === 'getStatus',
  commit: 'abc',
};

function bundleWith(extra: Record<string, string>) {
  const dir = join(mkdtempSync(join(tmpdir(), 'bundle-')), 'unit');
  writeMinimalBundle(dir, extra);
  return readBundle(dir);
}

const steps = (body: string[]) => ['apiVersion: hydraos.scenario/v1', 'kind: Steps', 'steps:', ...body].join('\n');

const manifestWithLayers = (layers: string) =>
  [
    'apiVersion: hydraos.scenario/v1',
    'kind: Scenario',
    'id: unit',
    'version: 1.0.0',
    'title: Unit',
    'author: hydraos',
    'authoredOn: { commit: abc, date: 2026-10-17 }',
    `baseline: { layers: [${layers}] }`,
  ].join('\n');

const knobs = (value: string) => `apiVersion: hydraos.scenario/v1\nkind: StackKnobs\nset:\n  telemetry.enable: '${value}'\n`;

const V = 'hydraos.scenario/v1';
const PIN = 'stackDefaults.spoke.BROKKR_LIVE_VERSION';
const KNOB_TYPE = 'a knob value is a string, a number or a boolean';
const FLEET_NODE = {
  index: 0,
  zone: 'sim-zone1',
  cpus: 4,
  memory_mb: 8192,
  disk_gb: 80,
  arch: null,
  disks: [],
  data_mtu: null,
  network_type: null,
};
const WELL_FORMED: Partial<Record<BaselineLayerId, unknown>> = {
  knobs: { apiVersion: V, kind: 'StackKnobs', set: { 'telemetry.enable': 'true' } },
  zones: { apiVersion: V, kind: 'Zones', zones: [{ name: 'sim-zone1', index: 0, bridges: 1 }] },
  fleet: { apiVersion: V, kind: 'Fleet', nodes: [FLEET_NODE] },
  pins: { apiVersion: V, kind: 'Pins', set: { [PIN]: '1.2.3' } },
};

function bundleWithLayers(docs: Partial<Record<BaselineLayerId, unknown>>) {
  const layers = BASELINE_LAYER_ORDER.filter((layer) => docs[layer] !== undefined);
  return bundleWith({
    'scenario.yaml': manifestWithLayers(layers.join(', ')),
    ...Object.fromEntries(layers.map((layer) => [BASELINE_FILES[layer], JSON.stringify(docs[layer])])),
  });
}

describe('validateBundle', () => {
  it('passes a valid bundle and derives its step kinds', () => {
    const report = validateBundle(bundleWith({}), ctx);
    expect(report.errors).toEqual([]);
    expect(report.requires.stepKinds).toEqual(['suite.run']);
  });

  it('blocks an unknown step kind', () => {
    const report = validateBundle(bundleWith({ 'steps.yaml': steps(['  - step: warp.drive']) }), ctx);
    expect(report.errors).toContain("missing step kind 'warp.drive'");
  });

  it('blocks a CEL error and names its location', () => {
    const report = validateBundle(
      bundleWith({ 'steps.yaml': steps(['  - step: assert', "    that: '${{ params.x == }}'"]) }),
      ctx,
    );
    expect(report.errors.some((e) => e.startsWith('steps.yaml $.steps[0].that:'))).toBe(true);
  });

  it('blocks a typo in a bare when condition at import, not at run time', () => {
    const report = validateBundle(
      bundleWith({ 'steps.yaml': steps(['  - step: assert', "    that: '${{ true }}'", '    when: params.x ==']) }),
      ctx,
    );
    expect(report.errors.some((e) => e.startsWith('steps.yaml $.steps[0].when:'))).toBe(true);
  });

  it('blocks an assert condition made of two templates, which renders as text', () => {
    const report = validateBundle(
      bundleWith({ 'steps.yaml': steps(['  - step: assert', "    that: '${{ true }} ${{ false }}'"]) }),
      ctx,
    );
    expect(report.errors).toContain(
      'steps.yaml $.steps[0].that: a condition of more than one template renders as text, not a boolean',
    );
  });

  it('blocks a literal with block that breaks the step schema', () => {
    const report = validateBundle(
      bundleWith({ 'steps.yaml': steps(['  - step: suite.run', '    with: { file: ../escape.ts }']) }),
      ctx,
    );
    expect(report.errors.some((e) => e.includes('suite.run') && e.includes('pattern'))).toBe(true);
  });

  it('blocks an unknown route and an unknown knob path', () => {
    const report = validateBundle(
      bundleWith({
        'scenario.yaml': [
          'apiVersion: hydraos.scenario/v1',
          'kind: Scenario',
          'id: unit',
          'version: 1.0.0',
          'title: Unit',
          'author: hydraos',
          'authoredOn: { commit: abc, date: 2026-10-17 }',
          'baseline: { layers: [knobs] }',
        ].join('\n'),
        'baseline/stack.yaml': 'apiVersion: hydraos.scenario/v1\nkind: StackKnobs\nset:\n  ports.redis: "1"\n',
        'steps.yaml': steps(['  - step: lab.request', '    with: { route: deleteEverything }']),
      }),
      ctx,
    );
    expect(report.errors).toContain("unknown lab route 'deleteEverything'");
    expect(report.errors).toContain("missing knob path 'ports.redis'");
  });

  it('blocks a lab.poll of an unknown lab route, as it does a lab.request', () => {
    const report = validateBundle(
      bundleWith({ 'steps.yaml': steps(['  - step: lab.poll', "    with: { route: deleteEverything, until: 'true' }"]) }),
      ctx,
    );
    expect(report.errors).toEqual(["unknown lab route 'deleteEverything'"]);
  });

  it('blocks a lab.poll of a lab route that is not a GET route, and passes one that is', () => {
    const withPost: ValidateContext = {
      ...ctx,
      routeExists: (base, route, method) =>
        base === 'lab' && (route === 'getStatus' || (route === 'controlService' && method === undefined)),
    };
    const poll = (route: string) =>
      validateBundle(
        bundleWith({ 'steps.yaml': steps(['  - step: lab.poll', `    with: { route: ${route}, until: 'true' }`]) }),
        withPost,
      );
    expect(poll('controlService').errors).toEqual([
      "$.steps[0] lab.poll repeats GET routes only; lab route 'controlService' is not one",
    ]);
    expect(poll('getStatus').errors).toEqual([]);
  });

  it('names a secret knob path and a missing one with distinct errors', () => {
    const report = validateBundle(
      bundleWith({
        'scenario.yaml': manifestWithLayers('knobs'),
        'baseline/stack.yaml':
          'apiVersion: hydraos.scenario/v1\nkind: StackKnobs\nset:\n  ports.redis: "1"\n  netris.air.token: x\n',
      }),
      ctx,
    );
    expect(report.errors).toEqual([
      "knob path 'netris.air.token' is a secret, which a bundle cannot carry",
      "missing knob path 'ports.redis'",
    ]);
  });

  it('names a slot- or host-specific knob path apart from a secret one', () => {
    const report = validateBundle(
      bundleWith({
        'scenario.yaml': manifestWithLayers('knobs'),
        'baseline/stack.yaml':
          'apiVersion: hydraos.scenario/v1\nkind: StackKnobs\nset:\n  lan.mode: loopback\n  netris.air.token: x\n',
      }),
      { ...ctx, knob: (path) => [...KNOBS, knobEntry('lan.mode', { portable: false })].find((k) => k.path === path) },
    );
    expect(report.errors).toEqual([
      "knob path 'lan.mode' is slot- or host-specific",
      "knob path 'netris.air.token' is a secret, which a bundle cannot carry",
    ]);
  });

  it('blocks a CEL error in an x-rule and names the rule', () => {
    const report = validateBundle(
      bundleWith({
        'params.schema.json': JSON.stringify({
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: {},
          'x-rules': [{ expr: 'params.x ==', message: 'bad' }],
        }),
      }),
      ctx,
    );
    expect(report.errors.some((e) => e.startsWith('params.schema.json $.x-rules[0]:'))).toBe(true);
  });

  it.each([
    ['a numeric bound on a string', { properties: { a: { type: 'string', minimum: 1 } } }, 'minimum'],
    ['a string bound on an integer', { properties: { a: { type: 'integer', minLength: 1 } } }, 'minLength'],
    ['a pattern that is not a regular expression', { properties: { a: { type: 'string', pattern: '(' } } }, 'regular'],
    ['a required name it does not declare', { properties: {}, required: ['ghost'] }, 'ghost'],
  ])('blocks a params schema with %s, which the run-time validator cannot compile', (_shape, doc, named) => {
    const report = validateBundle(
      bundleWith({
        'params.schema.json': JSON.stringify({
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          ...doc,
        }),
      }),
      ctx,
    );
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toMatch(/^params\.schema\.json: /);
    expect(report.errors[0]).toContain(named);
  });

  it('passes a params schema that carries every x- keyword the run-time validator knows', () => {
    const report = validateBundle(
      bundleWith({
        'params.schema.json': JSON.stringify({
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: {
            token: { type: 'string', 'x-secret': true },
            nodes: { type: 'array', items: { type: 'string' }, 'x-stackChoice': { source: 'fleet.nodes' } },
            os: { type: 'string', 'x-widget': 'rescue-os', 'x-fanout': true },
          },
          'x-rules': [{ expr: 'true', message: 'never' }],
        }),
      }),
      ctx,
    );
    expect(report.errors).toEqual([]);
  });

  it('blocks a steps expression in the target, which sees only params and env', () => {
    const report = validateBundle(
      bundleWith({
        'steps.yaml': [
          'apiVersion: hydraos.scenario/v1',
          'kind: Steps',
          "target: { select: '${{ steps.a.ok }}' }",
          'steps:',
          '  - step: suite.run',
          '    with: { file: test-smoke.test.ts }',
        ].join('\n'),
      }),
      ctx,
    );
    expect(report.errors.some((e) => e.startsWith('steps.yaml $.target.select:'))).toBe(true);
  });

  it('passes a params expression in a layer that takes parameters', () => {
    const report = validateBundle(
      bundleWith({ 'scenario.yaml': manifestWithLayers('knobs'), 'baseline/stack.yaml': knobs('${{ params.x }}') }),
      ctx,
    );
    expect(report.errors).toEqual([]);
    expect(report.requires.knobPaths).toEqual(['telemetry.enable']);
  });

  it('blocks a steps expression in a layer that takes parameters and names its path', () => {
    const report = validateBundle(
      bundleWith({ 'scenario.yaml': manifestWithLayers('knobs'), 'baseline/stack.yaml': knobs('${{ steps.a.ok }}') }),
      ctx,
    );
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toMatch(/^baseline knobs \$\.set\.telemetry\.enable: /);
  });

  it('blocks any expression in a layer that takes no parameters', () => {
    const report = validateBundle(
      bundleWith({
        'scenario.yaml': manifestWithLayers('zones'),
        'baseline/zones.yaml': "apiVersion: hydraos.scenario/v1\nkind: Zones\nzones:\n  - name: '${{ env.foo }}'\n",
      }),
      ctx,
    );
    expect(report.errors.some((e) => e.startsWith('baseline zones holds an expression;'))).toBe(true);
  });

  it('passes a well-formed document for every layer that has a document schema', () => {
    expect(validateBundle(bundleWithLayers(WELL_FORMED), ctx).errors).toEqual([]);
  });

  it.each([
    [
      'knobs',
      { apiVersion: V, kind: 'StackKnobs', set: { 'telemetry.enable': { on: true } } },
      'baseline knobs $.set.telemetry.enable: a knob value is a string, a number or a boolean',
    ],
    ['zones', { apiVersion: V, kind: 'Zones', zones: [] }, 'baseline zones $.zones: Array must contain at least 1 element(s)'],
    [
      'fleet',
      { apiVersion: V, kind: 'Fleet', nodes: [{ ...FLEET_NODE, index: 'one' }] },
      'baseline fleet $.nodes[0].index: Expected number, received string',
    ],
    [
      'pins',
      { apiVersion: V, kind: 'Pins', set: { 'telemetry.enable': '1' } },
      `baseline pins $.set.telemetry.enable: 'telemetry.enable' is not a pin; a pins document holds only ${PIN}`,
    ],
  ] as const)('blocks a malformed %s document at import and names the layer', (layer, doc, error) => {
    expect(validateBundle(bundleWithLayers({ ...WELL_FORMED, [layer]: doc }), ctx).errors).toEqual([error]);
  });

  it('blocks a layer document of another apiVersion with the message a run would give', () => {
    const doc = { apiVersion: 'hydraos.scenario/v0', kind: 'StackKnobs', set: {} };
    expect(validateBundle(bundleWithLayers({ ...WELL_FORMED, knobs: doc }), ctx).errors).toEqual([
      'baseline knobs: unsupported apiVersion hydraos.scenario/v0 for StackKnobs; this lab accepts hydraos.scenario/v1',
    ]);
  });

  it('blocks an empty layer file that the manifest lists', () => {
    const report = validateBundle(
      bundleWith({ 'scenario.yaml': manifestWithLayers('pins'), 'baseline/pins.yaml': '' }),
      ctx,
    );
    expect(report.errors).toEqual([
      'baseline pins: unsupported apiVersion undefined for Pins; this lab accepts hydraos.scenario/v1',
    ]);
  });

  it('passes a parameter layer whose kind and whole set render only at run time', () => {
    const doc = { apiVersion: V, kind: '${{ params.kind }}', set: '${{ params.set }}' };
    expect(validateBundle(bundleWithLayers({ knobs: doc, pins: doc }), ctx).errors).toEqual([]);
  });

  it('blocks an unknown key and a literal value error in a parameter layer that also holds a template', () => {
    const doc = { apiVersion: V, kind: '${{ params.kind }}', notes: 'x', set: { 'telemetry.enable': { on: true } } };
    expect(validateBundle(bundleWithLayers({ knobs: doc }), ctx).errors).toEqual([
      'baseline knobs $.set.telemetry.enable: a knob value is a string, a number or a boolean',
      "baseline knobs $: Unrecognized key(s) in object: 'notes'",
    ]);
  });

  it.each([
    ['an object knob value', { 'telemetry.enable': { on: '${{ params.on }}' } }, '$.set.telemetry.enable', KNOB_TYPE],
    ['an array knob value', { 'telemetry.enable': ['${{ params.on }}'] }, '$.set.telemetry.enable', KNOB_TYPE],
    ['an array set', ['${{ params.on }}'], '$.set', 'Expected object, received array'],
  ] as const)('blocks %s in a parameter layer when the template sits below it', (_name, set, at, message) => {
    const doc = { apiVersion: V, kind: 'StackKnobs', set };
    expect(validateBundle(bundleWithLayers({ knobs: doc }), ctx).errors).toEqual([`baseline knobs ${at}: ${message}`]);
  });

  it('blocks a pins key that is not a pin when its value holds a template', () => {
    const doc = { apiVersion: V, kind: 'Pins', set: { 'telemetry.enable': '${{ params.version }}' } };
    expect(validateBundle(bundleWithLayers({ pins: doc }), ctx).errors).toEqual([
      `baseline pins $.set.telemetry.enable: 'telemetry.enable' is not a pin; a pins document holds only ${PIN}`,
    ]);
  });

  it('passes a pin whose value holds a template', () => {
    const doc = { apiVersion: V, kind: 'Pins', set: { [PIN]: '${{ params.version }}' } };
    expect(validateBundle(bundleWithLayers({ pins: doc }), ctx).errors).toEqual([]);
  });

  it('blocks a templated value in a layer that takes no parameters as an expression and as a schema error', () => {
    const doc = { apiVersion: V, kind: 'Zones', zones: '${{ params.zones }}' };
    expect(validateBundle(bundleWithLayers({ zones: doc }), ctx).errors).toEqual([
      'baseline zones holds an expression; only knobs, topology, pins take parameters',
      'baseline zones $.zones: Expected array, received string',
    ]);
  });

  it('warns on a commit mismatch', () => {
    const report = validateBundle(bundleWith({}), { ...ctx, commit: 'def' });
    expect(report.warnings).toContain('authored on abc; this checkout is def');
  });
});
