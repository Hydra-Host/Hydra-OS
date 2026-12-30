// Proves the plan runner's cleanup semantics: an `always` step only logs its failure unless it is also `assert`,
// and a main-loop failure is never masked. No live stack: the steps are stubs and the clients never connect.
import { PlanJsonSchema, PlanStepJsonSchema } from '@repo/local-lab-contract';
import Redis from 'ioredis';
import { describe, expect, it, vi } from 'vitest';

import { planForScenario } from '../../../../local-lab/src/test/test-plan';
import { BridgeRedis } from '../bridge-redis';
import type { Fleet } from '../helpers';
import { HubAdminClient } from '../hub-client';
import { HubDB } from '../hub-db';
import { resolvePlan } from './presets';
import { type PreparedPlan, preparePlan, runPreparedPlan } from './run-plan';
import type { PlanContext, PlanStep } from './types';
import { validatePlan } from './validate-plan';

vi.mock('@repo/api-client/schemas/common', () => ({ isIpxeCustomOs: () => false }));
vi.mock('../hub-db', () => ({
  HubDB: class {
    static fromEnv() {
      return new this();
    }
  },
}));

const FLEET: Fleet = {
  network: { name: 'hydraos-net', cidr: '192.168.200.0/24', domain: 'sim', bmc_cidr: '192.168.105.0/24' },
  nodes: [],
  baremetal: null,
  planes: { vm: false, baremetal: false },
};

function context(): PlanContext {
  return {
    hubAdmin: new HubAdminClient('http://127.0.0.1:9'),
    hubDb: HubDB.fromEnv(),
    bridgeRedis: new BridgeRedis(new Redis({ lazyConnect: true }), 'unit-zone'),
    fleet: FLEET,
    deviceId: 'unit-device',
    dataIp: '10.0.0.1',
    scratch: {},
  };
}

function stubStep(id: string, ran: string[], failing: Map<string, Error>): PreparedPlan['steps'][number]['step'] {
  return {
    id,
    label: id,
    parseParams: (raw) => raw,
    exec: async () => {
      ran.push(id);
      const err = failing.get(id);
      if (err) throw err;
    },
  };
}

function prepared(steps: PlanStep[], ran: string[], failing: Map<string, Error>): PreparedPlan {
  return { name: 'unit', steps: steps.map((ps) => ({ ps, step: stubStep(ps.step, ran, failing) })) };
}

describe('runPreparedPlan cleanup semantics', () => {
  it('fails the run when an always+assert step throws', async () => {
    const ran: string[] = [];
    const released = new Error('cluster was not retired');
    const plan = prepared(
      [{ step: 'act' }, { step: 'check', always: true, assert: true }],
      ran,
      new Map([['check', released]]),
    );
    await expect(runPreparedPlan(context(), plan)).rejects.toBe(released);
    expect(ran).toEqual(['act', 'check']);
  });

  it('only logs a throwing always step that does not assert', async () => {
    const ran: string[] = [];
    const plan = prepared(
      [{ step: 'act' }, { step: 'tidy', always: true }],
      ran,
      new Map([['tidy', new Error('tidy failed')]]),
    );
    await expect(runPreparedPlan(context(), plan)).resolves.toBeUndefined();
    expect(ran).toEqual(['act', 'tidy']);
  });

  it('keeps the earlier main-loop failure when a later assert step also fails', async () => {
    const ran: string[] = [];
    const first = new Error('provision failed');
    const plan = prepared(
      [{ step: 'act' }, { step: 'tidy', always: true }, { step: 'check', always: true, assert: true }],
      ran,
      new Map([
        ['act', first],
        ['check', new Error('cluster was not retired')],
      ]),
    );
    await expect(runPreparedPlan(context(), plan)).rejects.toBe(first);
    expect(ran).toEqual(['act', 'tidy', 'check']);
  });

  it('reports the first of two failing assert steps and still runs the second', async () => {
    const ran: string[] = [];
    const first = new Error('first check');
    const plan = prepared(
      [
        { step: 'act' },
        { step: 'check-a', always: true, assert: true },
        { step: 'check-b', always: true, assert: true },
      ],
      ran,
      new Map([
        ['check-a', first],
        ['check-b', new Error('second check')],
      ]),
    );
    await expect(runPreparedPlan(context(), plan)).rejects.toBe(first);
    expect(ran).toEqual(['act', 'check-a', 'check-b']);
  });
});

describe('validatePlan carries assert', () => {
  it('keeps assert on a step and defaults it to false', () => {
    const plan = validatePlan({
      name: 'x',
      steps: [
        { step: 'end-rental', always: true },
        { step: 'verify-ufm-released', always: true, assert: true },
      ],
    });
    expect(plan.steps.map((s) => s.assert)).toEqual([false, true]);
  });

  // the lab builds plans against the contract's schema and this runner re-validates them by hand (hydrabot, !1446)
  it("keeps every field the contract's plan and step schemas accept", () => {
    const sample: Record<string, unknown> = { step: 'end-rental', params: { a: 1 }, always: true, assert: true };
    const stepKeys = Object.keys(PlanStepJsonSchema.innerType().shape);
    expect(Object.keys(sample).sort()).toEqual([...stepKeys].sort());
    const plan = validatePlan({ name: 'x', select: 'any', steps: [sample] });
    for (const key of stepKeys) expect(plan.steps[0]).toHaveProperty(key, sample[key]);
    // description is the runner's own: plan files carry it, the builder does not send it
    expect(Object.keys(plan).sort()).toEqual([...Object.keys(PlanJsonSchema.shape), 'description'].sort());
  });

  it('rejects a non-boolean assert', () => {
    expect(() => validatePlan({ name: 'x', steps: [{ step: 'end-rental', assert: 'yes' }] })).toThrow(
      /steps\[0\]\.assert must be a boolean/,
    );
  });
});

describe('ufm-partition plan as the lab serializes it', () => {
  const simPlan = JSON.stringify({
    name: 'ufm-partition',
    steps: [
      { step: 'provision', params: { deploymentName: 'e2e-ufm' } },
      { step: 'verify-ufm-partition' },
      { step: 'end-rental', always: true, assert: true },
      { step: 'verify-ufm-released', always: true, assert: true },
    ],
  });

  it('equals the plan the lab builds', () => {
    expect(JSON.parse(simPlan)).toEqual(planForScenario('ufm-partition'));
  });

  function stubbed(failing: Map<string, Error>, ran: string[]): PreparedPlan {
    const real = preparePlan(resolvePlan(simPlan));
    return { ...real, steps: real.steps.map(({ ps }) => ({ ps, step: stubStep(ps.step, ran, failing) })) };
  }

  it('fails when only the release check fails', async () => {
    const ran: string[] = [];
    const notRetired = new Error('Cluster c1 of partition 0x1004 was not retired');
    await expect(runPreparedPlan(context(), stubbed(new Map([['verify-ufm-released', notRetired]]), ran))).rejects.toBe(
      notRetired,
    );
    expect(ran).toEqual(['provision', 'verify-ufm-partition', 'end-rental', 'verify-ufm-released']);
  });

  it('passes when every step passes', async () => {
    await expect(runPreparedPlan(context(), stubbed(new Map(), []))).resolves.toBeUndefined();
  });
});
