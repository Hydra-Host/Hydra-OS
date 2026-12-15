import { describe, expect, it } from 'vitest';
import { applyParamDefaults, duplicateStepIdMessage, resolveRun } from './scenario-resolve';
import { ParamsDocSchema, ScenarioManifestSchema, StepsDocSchema } from './schemas/scenario';

const docs = {
  manifest: ScenarioManifestSchema.parse({
    apiVersion: 'hydraos.scenario/v1',
    kind: 'Scenario',
    id: 'lifecycle-quick',
    version: '1.0.0',
    title: 'Lifecycle: quick',
    author: 'hydraos',
    authoredOn: { commit: 'abc', date: '2026-10-17' },
  }),
  params: ParamsDocSchema.parse({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: {
      node: { type: 'integer' },
      include: { type: 'array', items: { type: 'string' }, default: ['provision', 'deprovision'] },
    },
  }),
  steps: StepsDocSchema.parse({
    apiVersion: 'hydraos.scenario/v1',
    kind: 'Steps',
    target: { select: "${{ 'provision' in params.include ? 'inventory' : 'any' }}", nodeParam: 'node' },
    steps: [{ step: 'provision' }, { id: 'call', step: 'hub.request', with: { route: 'getServer' } }],
    cleanup: [{ step: 'end-rental' }],
  }),
};
const env = { os: 'linux' as const, arch: 'x86_64', slot: 0 };
const resolveRoute = () => ({ base: 'hub' as const, method: 'GET' as const, path: '/api/v1/servers/:id' });

describe('resolveRun', () => {
  it('fills defaults, ids, the target and the request routes', () => {
    const params = applyParamDefaults(docs.params, {});
    const run = resolveRun({ runId: 'r', docs, params, env, resolveRoute });
    expect(params).toEqual({ include: ['provision', 'deprovision'] });
    expect(run.target).toEqual({ select: 'inventory', node: null });
    expect(run.steps.map((s) => s.id)).toEqual(['step1', 'call']);
    expect(run.steps[1]?.request?.path).toBe('/api/v1/servers/:id');
    expect(run.cleanup[0]?.id).toBe('cleanup1');
  });

  it('selects any device when provision is not included, and pins the node', () => {
    const run = resolveRun({ runId: 'r', docs, params: { include: ['deprovision'], node: 2 }, env, resolveRoute });
    expect(run.target).toEqual({ select: 'any', node: 2 });
  });

  it.each(['two', 2.5, -1])('rejects the node parameter %s because it is not a fleet node index', (node) => {
    expect(() => resolveRun({ runId: 'r', docs, params: { include: ['provision'], node }, env, resolveRoute })).toThrow(
      "parameter 'node' must be a fleet node index",
    );
  });

  it('refuses a templated route', () => {
    const bad = {
      ...docs,
      steps: { ...docs.steps, steps: [{ step: 'lab.request', with: { route: '${{ params.r }}' } }] },
    };
    expect(() => resolveRun({ runId: 'r', docs: bad, params: {}, env, resolveRoute })).toThrow('literal');
  });

  it.each([
    [
      'two steps that set the same id',
      {
        steps: [
          { id: 'a', step: 'provision' },
          { id: 'a', step: 'end-rental' },
        ],
      },
      "step id 'a' is used by both steps[0] and steps[1]",
    ],
    [
      'an id that equals the generated id of a later step',
      { steps: [{ id: 'step2', step: 'provision' }, { step: 'end-rental' }] },
      "step id 'step2' is used by both steps[0] and steps[1]",
    ],
    [
      'a step id that equals the generated id of a check',
      { checks: [{ step: 'provision' }], steps: [{ id: 'check1', step: 'provision' }] },
      "step id 'check1' is used by both checks[0] and steps[0]",
    ],
    [
      'an id that a step and a cleanup step share',
      {
        steps: [{ step: 'provision' }, { id: 'undo', step: 'end-rental' }],
        cleanup: [{ id: 'undo', step: 'end-rental' }],
      },
      "step id 'undo' is used by both steps[1] and cleanup[0]",
    ],
  ])('refuses %s', (_title, phases, error) => {
    const dup = { ...docs, steps: StepsDocSchema.parse({ ...docs.steps, checks: [], cleanup: [], ...phases }) };
    expect(() => resolveRun({ runId: 'r', docs: dup, params: { include: ['provision'] }, env, resolveRoute })).toThrow(
      error,
    );
  });

  it('resolves the lab route a lab.poll step repeats', () => {
    const seen: string[] = [];
    const poll = {
      ...docs,
      steps: { ...docs.steps, steps: [{ step: 'lab.poll', with: { route: 'getRun', until: 'true' } }] },
    };
    const run = resolveRun({
      runId: 'r',
      docs: poll,
      params: { include: ['provision'] },
      env,
      resolveRoute: (base, route) => {
        seen.push(`${base}:${route}`);
        return { base, method: 'GET', path: '/api/runs/:runId' };
      },
    });
    expect(seen).toEqual(['lab:getRun']);
    expect(run.steps[0]?.request?.path).toBe('/api/runs/:runId');
  });
});

describe('duplicateStepIdMessage', () => {
  const stepsDoc = (phases: Record<string, unknown>) =>
    StepsDocSchema.parse({ ...docs.steps, checks: [], cleanup: [], ...phases });

  it('names an author id that equals the generated id of an earlier step', () => {
    const doc = stepsDoc({ steps: [{ step: 'provision' }, { id: 'step1', step: 'end-rental' }] });
    expect(duplicateStepIdMessage(doc)).toBe("step id 'step1' is used by both steps[0] and steps[1]");
  });

  it('names an author id that a check and a cleanup step share', () => {
    const doc = stepsDoc({
      checks: [{ id: 'probe', step: 'provision' }],
      cleanup: [{ id: 'probe', step: 'end-rental' }],
    });
    expect(duplicateStepIdMessage(doc)).toBe("step id 'probe' is used by both checks[0] and cleanup[0]");
  });

  it('returns null when every author and generated id is unique', () => {
    expect(duplicateStepIdMessage(docs.steps)).toBeNull();
  });
});
