import { describe, expect, it } from 'vitest';
import {
  BASELINE_FILES,
  BASELINE_LAYER_ORDER,
  BASELINE_LAYER_TAKES_PARAMS,
  BUNDLE_FILES,
  LayerChangeSchema,
  ParamsDocSchema,
  PromotableLayerSchema,
  ReferenceResultSchema,
  ResolvedRunSchema,
  scenarioCaseName,
  ScenarioManifestSchema,
  scenarioStepTitle,
  scenarioSuiteName,
  StepsDocSchema,
  upgradeScenarioDoc,
} from './scenario';

const manifest = {
  apiVersion: 'hydraos.scenario/v1',
  kind: 'Scenario',
  id: 'lifecycle-quick',
  version: '1.0.0',
  title: 'Lifecycle: quick',
  author: 'hydraos',
  authoredOn: { commit: '99491f302', date: '2026-10-17' },
};

describe('scenario manifest', () => {
  it('defaults the reset mode to soft and the layers to none', () => {
    const parsed = ScenarioManifestSchema.parse(manifest);
    expect(parsed.baseline).toEqual({ reset: 'soft', layers: [] });
    expect(parsed.requires.stepKinds).toEqual([]);
  });

  it('rejects a version that is not X.Y.Z', () => {
    expect(ScenarioManifestSchema.safeParse({ ...manifest, version: '1.0' }).success).toBe(false);
  });

  it('rejects an uppercase id', () => {
    expect(ScenarioManifestSchema.safeParse({ ...manifest, id: 'Lifecycle' }).success).toBe(false);
  });

  it('rejects an authoredOn date that is not YYYY-MM-DD', () => {
    for (const date of ['yesterday', '2026-13-99', '2026-10-17T10:00:00Z']) {
      const authoredOn = { commit: 'abc', date };
      expect(ScenarioManifestSchema.safeParse({ ...manifest, authoredOn }).success).toBe(false);
    }
  });

  it('rejects an id that ends with a dash', () => {
    expect(ScenarioManifestSchema.safeParse({ ...manifest, id: 'lifecycle-' }).success).toBe(false);
  });

  it('rejects an author handle that starts or ends with a dash, so a fork id stays valid', () => {
    for (const author of ['-hydraos', 'hydraos-', '-'])
      expect(ScenarioManifestSchema.safeParse({ ...manifest, author }).success).toBe(false);
    expect(ScenarioManifestSchema.safeParse({ ...manifest, author: 'b-mars' }).success).toBe(true);
  });

  it('defaults controlCenter to false and keeps a declared one', () => {
    expect(ScenarioManifestSchema.parse(manifest).requires.controlCenter).toBe(false);
    const parsed = ScenarioManifestSchema.parse({ ...manifest, requires: { controlCenter: true } });
    expect(parsed.requires.controlCenter).toBe(true);
  });

  it('accepts a one-character id and a 63-character id, and rejects a 64-character id', () => {
    expect(ScenarioManifestSchema.safeParse({ ...manifest, id: 'a' }).success).toBe(true);
    expect(ScenarioManifestSchema.safeParse({ ...manifest, id: `a${'-b'.repeat(31)}` }).success).toBe(true);
    expect(ScenarioManifestSchema.safeParse({ ...manifest, id: `a${'-b'.repeat(31)}c` }).success).toBe(false);
  });
});

describe('upgradeScenarioDoc', () => {
  it('moves a brokkr.scenario/v1 document to hydraos.scenario/v1 and leaves any other value alone', () => {
    expect(
      ScenarioManifestSchema.parse(upgradeScenarioDoc({ ...manifest, apiVersion: 'brokkr.scenario/v1' })).apiVersion,
    ).toBe('hydraos.scenario/v1');
    const other = { apiVersion: 'hydraos.scenario/v2' };
    expect(upgradeScenarioDoc(other)).toBe(other);
    expect(upgradeScenarioDoc('brokkr.scenario/v1')).toBe('brokkr.scenario/v1');
  });
});

describe('bundle file tables', () => {
  it('name the five top-level documents and one baseline file per layer', () => {
    expect(BUNDLE_FILES).toEqual({
      manifest: 'scenario.yaml',
      params: 'params.schema.json',
      steps: 'steps.yaml',
      reference: 'reference.json',
      index: 'bundle.index.json',
    });
    expect(Object.keys(BASELINE_FILES)).toEqual(BASELINE_LAYER_ORDER);
    expect(Object.values(BASELINE_FILES).every((file) => file.startsWith('baseline/'))).toBe(true);
  });

  it('are frozen, so no process renames a bundle file at run time', () => {
    expect(Object.isFrozen(BUNDLE_FILES)).toBe(true);
    expect(Object.isFrozen(BASELINE_FILES)).toBe(true);
  });
});

describe('promotable layers', () => {
  it('lists the layers that take parameters, in converge order', () => {
    expect(PromotableLayerSchema.options).toEqual(BASELINE_LAYER_ORDER.filter((l) => BASELINE_LAYER_TAKES_PARAMS[l]));
    expect(Object.keys(BASELINE_LAYER_TAKES_PARAMS)).toEqual(BASELINE_LAYER_ORDER);
    expect(Object.isFrozen(BASELINE_LAYER_TAKES_PARAMS)).toBe(true);
  });

  it('refuses a layer that takes no parameters', () => {
    const literal = BASELINE_LAYER_ORDER.filter((l) => !BASELINE_LAYER_TAKES_PARAMS[l]);
    expect(literal.length).toBeGreaterThan(0);
    for (const layer of literal) expect(PromotableLayerSchema.safeParse(layer).success).toBe(false);
  });
});

describe('steps document', () => {
  it('rejects a step id that is not a CEL identifier', () => {
    const doc = { apiVersion: 'hydraos.scenario/v1', kind: 'Steps', steps: [{ id: 'wait-agents', step: 'assert' }] };
    expect(StepsDocSchema.safeParse(doc).success).toBe(false);
  });

  it('keeps retry, timeout, when and expect on a parsed step', () => {
    const doc = {
      apiVersion: 'hydraos.scenario/v1',
      kind: 'Steps',
      steps: [
        {
          id: 'agents',
          step: 'assert',
          that: '${{ true }}',
          timeout: '15m',
          retry: { attempts: 3, interval: '30s' },
          when: "${{ 'a' in params.include }}",
          expect: 'fail',
        },
      ],
    };
    const parsed = StepsDocSchema.parse(doc);
    expect(parsed.steps[0]).toEqual({
      id: 'agents',
      step: 'assert',
      with: {},
      that: '${{ true }}',
      timeout: '15m',
      retry: { attempts: 3, interval: '30s' },
      when: "${{ 'a' in params.include }}",
      expect: 'fail',
    });
    expect(parsed.target).toEqual({ select: 'inventory' });
    expect(parsed.cleanup).toEqual([]);
  });
});

describe('params document', () => {
  it('accepts a stackChoice and a secret parameter', () => {
    const doc = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      additionalProperties: false,
      properties: {
        node: { type: 'integer', 'x-stackChoice': { source: 'fleet.nodes' }, 'x-fanout': true },
        token: { type: 'string', 'x-secret': true },
      },
    };
    const parsed = ParamsDocSchema.parse(doc);
    expect(parsed.properties.node?.['x-stackChoice']).toEqual({ source: 'fleet.nodes', multi: false });
  });

  it('takes x-widget for the four editors and leaves list pickers to x-stackChoice', () => {
    const withWidget = (widget: string) => ({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { value: { type: 'string', 'x-widget': widget } },
    });
    for (const widget of ['cloud-init', 'ipxe', 'rescue-os', 'plan-builder'])
      expect(ParamsDocSchema.safeParse(withWidget(widget)).success, widget).toBe(true);
    for (const widget of ['layers', 'base-os', 'disk-layouts'])
      expect(ParamsDocSchema.safeParse(withWidget(widget)).success, widget).toBe(false);
  });

  it('rejects an unknown keyword', () => {
    const doc = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      additionalProperties: false,
      properties: { node: { type: 'integer', widget: 'x' } },
    };
    expect(ParamsDocSchema.safeParse(doc).success).toBe(false);
  });
});

describe('resolved run', () => {
  it('requires an id on every resolved step', () => {
    const run = {
      runId: 'r1',
      bundleId: 'smoke',
      bundleVersion: '1.0.0',
      params: {},
      env: { os: 'linux', arch: 'x86_64', slot: 3 },
      target: { select: 'inventory', node: null },
      checks: [],
      steps: [{ step: 'suite.run', with: { file: 'test-smoke.test.ts' } }],
      cleanup: [],
    };
    expect(ResolvedRunSchema.safeParse(run).success).toBe(false);
  });

  it('keeps the converge order of the layers', () => {
    expect(BASELINE_LAYER_ORDER).toEqual(['knobs', 'zones', 'fleet', 'hubData', 'topology', 'pins']);
  });
});

describe('scenario case name', () => {
  it('is the describe title and the it title joined the way vitest joins a full name', () => {
    const step = { id: 'agents', step: 'assert', label: 'Agents report' };
    expect(scenarioSuiteName('netris-upgrade', 'checks')).toBe('scenario netris-upgrade · checks');
    expect(scenarioStepTitle(step)).toBe('agents · Agents report');
    expect(scenarioCaseName('netris-upgrade', 'checks', step)).toBe(
      'scenario netris-upgrade · checks agents · Agents report',
    );
  });

  it('names the catalog step when the step has no label', () => {
    expect(scenarioCaseName('smoke', 'steps', { id: 'run', step: 'suite.run' })).toBe(
      'scenario smoke · steps run · suite.run',
    );
  });

  it('tells apart two steps whose ids end alike', () => {
    const names = ['run', 'rerun'].map((id) => scenarioCaseName('run', 'steps', { id, step: 'assert' }));
    expect(names.filter((n) => n === scenarioCaseName('run', 'steps', { id: 'run', step: 'assert' }))).toHaveLength(1);
  });
});

describe('reference result', () => {
  const reference = {
    apiVersion: 'hydraos.scenario/v1',
    kind: 'ReferenceResult',
    runId: 'r1',
    commit: 'abc',
    os: 'linux',
    arch: 'x64',
    finishedAt: 1,
    steps: [{ id: 'step1', step: 'assert', status: 'passed' }],
  };

  it('round-trips a reference with its envelope', () => {
    expect(ReferenceResultSchema.parse(JSON.parse(JSON.stringify(reference)))).toEqual(reference);
  });

  it('rejects a reference without the envelope or of another kind', () => {
    const { apiVersion: _version, kind: _kind, ...bare } = reference;
    expect(ReferenceResultSchema.safeParse(bare).success).toBe(false);
    expect(ReferenceResultSchema.safeParse({ ...reference, kind: 'Scenario' }).success).toBe(false);
  });
});

describe('layer change', () => {
  const change = { layer: 'topology', summary: 'join the host mesh', details: [], dataLoss: false };

  it('says whether applying it runs commands on the user machine', () => {
    expect(LayerChangeSchema.parse({ ...change, hostExec: true }).hostExec).toBe(true);
    expect(LayerChangeSchema.safeParse(change).success).toBe(false);
  });
});
