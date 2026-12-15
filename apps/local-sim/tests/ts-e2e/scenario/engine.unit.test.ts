import type { ResolvedRun, ResolvedStep } from '@repo/local-lab-contract';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { StepImpl } from '../plan/step-packs';
import { StepFailure, stepImplRegistry } from '../plan/step-packs';
import { ScenarioEngine, scenarioPhase } from './engine';
import { readBundleDocs, resolveStepsOnly } from './load-run';
import { freshState, readState, type ScenarioState, statePath, writeState } from './state';

const run = (steps: ResolvedStep[], cleanup: ResolvedStep[] = []): ResolvedRun => ({
  runId: 'r1',
  bundleId: 'unit',
  bundleVersion: '1.0.0',
  params: { want: 'b' },
  env: { os: 'linux', arch: 'x86_64', slot: 0 },
  anchors: {},
  target: { select: 'inventory', node: null },
  checks: [],
  steps,
  cleanup,
});

function engineWith(impls: Record<string, StepImpl>, r: ResolvedRun) {
  const saved: ScenarioState[] = [];
  const engine = new ScenarioEngine(r, freshState(), {
    impls: { get: async (id) => impls[id] ?? Promise.reject(new Error(`unknown step '${id}'`)) },
    clients: async () => Promise.reject(new Error('no clients in a unit test')),
    selectDevice: async () => null,
    resolveDataIp: async () => '10.0.0.1',
    emit: () => undefined,
    persist: (state) => saved.push(structuredClone(state)),
  });
  return { engine, saved };
}

const impl = (id: string, run: StepImpl['run'], needsDevice = false): StepImpl => ({
  id,
  needsDevice,
  parseArgs: (raw) => raw,
  run,
});

const down = async () => Promise.reject(new Error('down'));

describe('ScenarioEngine', () => {
  it('passes outputs to a later step through a template', async () => {
    const seen: unknown[] = [];
    const { engine } = engineWith(
      {
        a: impl('a', async () => ({ v: 'b' })),
        b: impl('b', async ({ args }) => {
          seen.push(args);
        }),
      },
      run([
        { id: 'first', step: 'a', with: {} },
        { id: 'second', step: 'b', with: { got: '${{ steps.first.outputs.v }}' } },
      ]),
    );
    await engine.runStep(engine.stepsFor('steps')[0]!, 'steps');
    await engine.runStep(engine.stepsFor('steps')[1]!, 'steps');
    expect(seen).toEqual([{ got: 'b' }]);
  });

  it('retries until an attempt passes', async () => {
    let calls = 0;
    const { engine } = engineWith(
      {
        flaky: impl('flaky', async () => {
          calls += 1;
          if (calls < 2) throw new Error('not yet');
        }),
      },
      run([{ id: 's', step: 'flaky', with: {}, retry: { attempts: 3, interval: '1ms' } }]),
    );
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).resolves.toEqual({ status: 'passed' });
    expect(calls).toBe(2);
  });

  it('fails a step that runs past its timeout', async () => {
    const { engine } = engineWith(
      { slow: impl('slow', () => new Promise(() => undefined)) },
      run([{ id: 's', step: 'slow', with: {}, timeout: '20ms' }]),
    );
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow('timed out');
  });

  it('turns an expected failure into a pass', async () => {
    const { engine } = engineWith(
      { boom: impl('boom', async () => Promise.reject(new Error('down'))) },
      run([{ id: 's', step: 'boom', with: {}, expect: 'fail' }]),
    );
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).resolves.toEqual({ status: 'passed' });
  });

  it('fails an expected failure whose with does not render', async () => {
    const { engine } = engineWith(
      { boom: impl('boom', down) },
      run([{ id: 's', step: 'boom', with: { v: '${{ parms.x }}' }, expect: 'fail' }]),
    );
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow('parms');
  });

  it('fails an expected failure whose args do not parse', async () => {
    const strict: StepImpl = {
      id: 'boom',
      needsDevice: false,
      parseArgs: () => {
        throw new Error('bad args');
      },
      run: down,
    };
    const { engine } = engineWith({ boom: strict }, run([{ id: 's', step: 'boom', with: {}, expect: 'fail' }]));
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow('bad args');
  });

  it('fails an expected failure whose clients cannot start', async () => {
    const { engine } = engineWith(
      { boom: impl('boom', down, true) },
      run([{ id: 's', step: 'boom', with: {}, expect: 'fail' }]),
    );
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow('no clients');
  });

  it('fails an expected failure whose own call for its clients cannot start', async () => {
    const { engine } = engineWith(
      {
        api: impl('api', async ({ clients }) => {
          await clients();
        }),
      },
      run([{ id: 's', step: 'api', with: {}, expect: 'fail' }]),
    );
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow('no clients');
  });

  it('fails an expected failure whose assert condition cannot be evaluated', async () => {
    const assert = await stepImplRegistry().get('assert');
    const { engine } = engineWith(
      { assert },
      run([{ id: 's', step: 'assert', with: {}, that: 'steps.missing.outputs.v == 1', expect: 'fail' }]),
    );
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow('missing');
  });

  it('fails an expected failure whose assert condition is not a boolean', async () => {
    const assert = await stepImplRegistry().get('assert');
    const { engine } = engineWith(
      { assert },
      run([{ id: 's', step: 'assert', with: {}, that: 'params.want', expect: 'fail' }]),
    );
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow('not a boolean');
  });

  it('fails an expected failure whose assert has no condition', async () => {
    const assert = await stepImplRegistry().get('assert');
    const { engine } = engineWith({ assert }, run([{ id: 's', step: 'assert', with: {}, expect: 'fail' }]));
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow("has no 'that'");
  });

  it('passes an expected failure whose assert condition is false', async () => {
    const assert = await stepImplRegistry().get('assert');
    const { engine } = engineWith(
      { assert },
      run([{ id: 's', step: 'assert', with: {}, that: "params.want == 'a'", expect: 'fail' }]),
    );
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).resolves.toEqual({ status: 'passed' });
  });

  it('fails an expected failure that runs past its timeout', async () => {
    const { engine } = engineWith(
      { slow: impl('slow', () => new Promise(() => undefined)) },
      run([{ id: 's', step: 'slow', with: {}, timeout: '20ms', expect: 'fail' }]),
    );
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow('timed out');
  });

  it('skips a step whose condition is false', async () => {
    const { engine } = engineWith(
      { a: impl('a', async () => undefined) },
      run([{ id: 's', step: 'a', with: {}, when: "${{ params.want == 'a' }}" }]),
    );
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).resolves.toEqual({
      status: 'skipped',
      reason: 'when is false',
    });
  });

  it('skips later steps after a failure but runs every cleanup step', async () => {
    const ran: string[] = [];
    const { engine, saved } = engineWith(
      {
        boom: impl('boom', async () => Promise.reject(new StepFailure('broke', { cases: 1 }))),
        ok: impl('ok', async ({ step }) => {
          ran.push(step.id);
        }),
      },
      run(
        [
          { id: 'a', step: 'boom', with: {} },
          { id: 'b', step: 'ok', with: {} },
        ],
        [{ id: 'c', step: 'ok', with: {} }],
      ),
    );
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow('broke');
    await expect(engine.runStep(engine.stepsFor('steps')[1]!, 'steps')).resolves.toEqual({
      status: 'skipped',
      reason: 'an earlier step failed',
    });
    await engine.runStep(engine.stepsFor('cleanup')[0]!, 'cleanup');
    expect(ran).toEqual(['c']);
    expect(saved.at(-1)?.outputs.a).toEqual({ cases: 1 });
  });

  it('fails an unknown step and skips the later steps', async () => {
    const { engine, saved } = engineWith(
      { ok: impl('ok', async () => undefined) },
      run([
        { id: 'a', step: 'nope', with: {} },
        { id: 'b', step: 'ok', with: {} },
      ]),
    );
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow("unknown step 'nope'");
    await expect(engine.runStep(engine.stepsFor('steps')[1]!, 'steps')).resolves.toEqual({
      status: 'skipped',
      reason: 'an earlier step failed',
    });
    expect(saved.at(-1)?.failed).toBe(true);
  });

  it('fails a step whose when cannot be evaluated and skips the later steps', async () => {
    const { engine, saved } = engineWith(
      { ok: impl('ok', async () => undefined) },
      run([
        { id: 'a', step: 'ok', with: {}, when: '${{ parms.x }}' },
        { id: 'b', step: 'ok', with: {} },
      ]),
    );
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow('parms');
    await expect(engine.runStep(engine.stepsFor('steps')[1]!, 'steps')).resolves.toEqual({
      status: 'skipped',
      reason: 'an earlier step failed',
    });
    expect(saved.at(-1)?.failed).toBe(true);
  });

  it('fails a device step when the clients cannot start', async () => {
    const { engine } = engineWith(
      { dev: impl('dev', async () => undefined, true) },
      run([{ id: 's', step: 'dev', with: {} }]),
    );
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow('no clients');
  });
});

describe('lab.poll', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const poll = (until: string, within: string): ResolvedStep => ({
    id: 'p',
    step: 'lab.poll',
    with: { route: 'getRun', params: { runId: 'r9' }, until, within, interval: '1ms' },
    request: { base: 'lab', method: 'GET', path: '/api/runs/:runId' },
  });

  it('stops polling once the predicate holds', async () => {
    const answers = ['running', 'running', 'passed'];
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ status: answers.shift() ?? 'passed' }));
    });
    const impl = await stepImplRegistry().get('lab.poll');
    const { engine, saved } = engineWith({ 'lab.poll': impl }, run([poll("body.status == 'passed'", '10s')]));
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).resolves.toEqual({ status: 'passed' });
    expect(urls).toHaveLength(3);
    expect(urls[0]).toMatch(/\/api\/runs\/r9$/);
    expect(saved.at(-1)?.outputs.p).toEqual({ status: 200, body: { status: 'passed' }, attempts: 3 });
  });

  it('fails at the deadline when the predicate never holds', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ status: 'running' })));
    const impl = await stepImplRegistry().get('lab.poll');
    const { engine, saved } = engineWith({ 'lab.poll': impl }, run([poll("body.status == 'passed'", '30ms')]));
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow('did not hold within 30ms');
    expect(saved.at(-1)?.outputs.p).toMatchObject({ status: 200, body: { status: 'running' } });
  });

  it('refuses to repeat a route that is not a GET', async () => {
    const impl = await stepImplRegistry().get('lab.poll');
    const step = { ...poll('true', '1s'), request: { base: 'lab' as const, method: 'POST' as const, path: '/x' } };
    expect(() => impl.parseArgs(step.with, step)).toThrow('GET');
  });
});

describe('lab.wait-run', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const wait = (within: string): ResolvedStep => ({
    id: 'w',
    step: 'lab.wait-run',
    with: { runId: 'r9', within, interval: '1ms' },
  });
  const runBody = (status: string, exitCode: number | null) => JSON.stringify({ runId: 'r9', status, exitCode });

  it('waits for the run to pass and returns its outcome', async () => {
    const answers = [runBody('running', null), runBody('passed', 0)];
    vi.stubGlobal('fetch', async () => new Response(answers.shift() ?? runBody('passed', 0)));
    const impl = await stepImplRegistry().get('lab.wait-run');
    const { engine, saved } = engineWith({ 'lab.wait-run': impl }, run([wait('10s')]));
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).resolves.toEqual({ status: 'passed' });
    expect(saved.at(-1)?.outputs.w).toEqual({ runId: 'r9', status: 'passed', exitCode: 0 });
  });

  it('fails when the run ends failed', async () => {
    vi.stubGlobal('fetch', async () => new Response(runBody('failed', 2)));
    const impl = await stepImplRegistry().get('lab.wait-run');
    const { engine } = engineWith({ 'lab.wait-run': impl }, run([wait('10s')]));
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow("run 'r9' ended failed");
  });

  it('fails at the deadline while the run is still running', async () => {
    vi.stubGlobal('fetch', async () => new Response(runBody('running', null)));
    const impl = await stepImplRegistry().get('lab.wait-run');
    const { engine } = engineWith({ 'lab.wait-run': impl }, run([wait('30ms')]));
    await expect(engine.runStep(engine.stepsFor('steps')[0]!, 'steps')).rejects.toThrow('still running after 30ms');
  });
});

describe('scenarioPhase', () => {
  it('rejects an unknown SIM_SCENARIO_PHASE', () => {
    expect(() => scenarioPhase('verify')).toThrow("SIM_SCENARIO_PHASE 'verify' is not checks, steps or cleanup");
  });
});

describe('statePath', () => {
  it('starts a run without SIM_SCENARIO_STATE from empty state after an earlier run failed', () => {
    const earlier = statePath({}, 'r1');
    try {
      writeState(earlier, { ...freshState(), deviceId: 'd1', outputs: { a: { v: 1 } }, failed: true });
      expect(readState(statePath({}, 'r1'))).toEqual(freshState());
    } finally {
      rmSync(earlier, { force: true });
    }
  });

  it.each([
    ['an empty', ''],
    ['a truncated', '{"deviceId":"d1","dataIp'],
    ['a malformed', '{"deviceId":1}'],
  ])('loads %s state.json as fresh state with a warning', (_kind, text) => {
    const dir = mkdtempSync(join(tmpdir(), 'sim-state-'));
    try {
      const file = join(dir, 'state.json');
      writeFileSync(file, text);
      const warnings: string[] = [];
      expect(readState(file, (message) => warnings.push(message))).toEqual(freshState());
      expect(warnings).toEqual([expect.stringContaining(file)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('replaces the state file whole and leaves no temporary file behind', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sim-state-'));
    try {
      const file = join(dir, 'state.json');
      writeState(file, { ...freshState(), deviceId: 'd1' });
      writeState(file, { ...freshState(), deviceId: 'd2' });
      expect(readdirSync(dir)).toEqual(['state.json']);
      expect(readState(file).deviceId).toBe('d2');
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('continues the state file that SIM_SCENARIO_STATE names', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sim-state-'));
    try {
      const file = join(dir, 'state.json');
      const state = { ...freshState(), deviceId: 'd1', failed: true };
      writeState(file, state);
      expect(readState(statePath({ SIM_SCENARIO_STATE: file }, 'r1'))).toEqual(state);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveStepsOnly', () => {
  const bundleDir = (requires: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'sim-bundle-'));
    writeFileSync(
      join(dir, 'scenario.yaml'),
      [
        'apiVersion: hydraos.scenario/v1',
        'kind: Scenario',
        'id: needs-lab',
        'version: 1.0.0',
        'title: Needs the lab',
        'author: hydraos',
        "authoredOn: { commit: abc123, date: '2026-10-17' }",
        requires,
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'params.schema.json'),
      JSON.stringify({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object' }),
    );
    writeFileSync(
      join(dir, 'steps.yaml'),
      ['apiVersion: hydraos.scenario/v1', 'kind: Steps', 'steps:', '  - step: assert', "    that: 'true'"].join('\n'),
    );
    return dir;
  };

  it('refuses a bundle that needs the control center and names it', () => {
    const dir = bundleDir('requires: { controlCenter: true }');
    try {
      expect(() => resolveStepsOnly(dir, {})).toThrow(
        'bundle needs-lab needs the control center; SIM_BUNDLE runs steps only',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves a bundle that runs its steps alone', () => {
    const dir = bundleDir('requires: {}');
    try {
      expect(resolveStepsOnly(dir, { TEST_RUN_ID: 't1' })).toMatchObject({ runId: 't1', bundleId: 'needs-lab' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('readBundleDocs', () => {
  it('loads an unquoted manifest date as a string', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sim-bundle-'));
    try {
      writeFileSync(
        join(dir, 'scenario.yaml'),
        [
          'apiVersion: hydraos.scenario/v1',
          'kind: Scenario',
          'id: unit',
          'version: 1.0.0',
          'title: Unit',
          'author: hydraos',
          'authoredOn:',
          '  commit: abc123',
          '  date: 2026-10-17',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, 'params.schema.json'),
        JSON.stringify({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object' }),
      );
      writeFileSync(
        join(dir, 'steps.yaml'),
        ['apiVersion: hydraos.scenario/v1', 'kind: Steps', 'steps:', '  - step: assert', "    that: 'true'"].join('\n'),
      );
      expect(readBundleDocs(dir).manifest.authoredOn.date).toBe('2026-10-17');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
