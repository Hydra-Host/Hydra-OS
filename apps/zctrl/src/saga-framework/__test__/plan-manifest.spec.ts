import { describe, expect, it } from 'vitest';

import type { LifecyclePlan, LifecyclePlanStep } from '../plan.types';
import { SagaRunnerService, isUnstartedPlan } from '../saga-runner.service';
import type { SagaSteps } from '../saga.types';
import { JobStatus } from '../state.types';
import { buildPlanManifest, inGroup } from '../step-groups';
import { ENRICH_VIA_PXE_SAGA, PROVISION_SAGA } from './builtin-sagas.fixture';
import {
  ScriptedOutcomeQueue,
  makeInMemoryPlanManager,
  makeNotificationRecorder,
  makePlan,
  makeScriptedStep,
  makeStep,
  type NotificationEvent,
  type ScriptedOutcome,
} from './saga-harness';

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const idle = async () => ({});

const GROUPED: SagaSteps = {
  name: 'provision',
  steps: [
    ...inGroup('prepare', [{ name: 'check', operation: 'Check readiness', execute: idle }]),
    ...inGroup('power_cycle', [{ name: 'off', execute: idle }]),
  ],
};

async function run(
  saga: SagaSteps,
  outcomes: ScriptedOutcome[],
  plan: Partial<LifecyclePlan> = {},
  steps: Record<string, Partial<LifecyclePlanStep>> = {},
): Promise<NotificationEvent[]> {
  const notifications: NotificationEvent[] = [];
  const execute = makeScriptedStep(new ScriptedOutcomeQueue(outcomes), []);
  const scripted: SagaSteps = { ...saga, steps: saga.steps.map((step) => ({ ...step, execute })) };
  const initial = makePlan(
    saga.steps.map((step) => makeStep(step.name, { operation: step.operation ?? '', ...steps[step.name] })),
    { plan_id: 'plan-1', ...plan },
  );
  const { manager } = makeInMemoryPlanManager(initial, []);
  const runner = new SagaRunnerService(manager, makeNotificationRecorder(notifications), silentLogger);
  await runner.execute(scripted, { planId: 'plan-1', payload: {} });
  return notifications;
}

describe('the plan manifest', () => {
  it('is sent once as a running __plan__ row before the first step runs', async () => {
    const notifications = await run(GROUPED, [
      { step: 'check', result: { ok: 1 } },
      { step: 'off', result: { ok: 1 } },
    ]);

    expect(notifications[0]).toMatchObject({
      step_name: '__plan__',
      status: JobStatus.RUNNING,
      result: {
        steps: [
          { step_name: 'check', operation: 'Check readiness', group: 'prepare' },
          { step_name: 'off', operation: null, group: 'power_cycle' },
        ],
      },
    });
    expect(notifications[1]).toMatchObject({ step_name: 'check', status: JobStatus.RUNNING });
    expect(notifications.filter((n) => n.step_name === '__plan__' && n.status === JobStatus.RUNNING)).toHaveLength(1);
  });

  it('is not sent again when a started plan resumes', async () => {
    const notifications = await run(
      GROUPED,
      [{ step: 'off', result: {} }],
      { status: JobStatus.PENDING, started_at: null },
      { check: { status: JobStatus.COMPLETED, started_at: 100, completed_at: 101 } },
    );

    expect(notifications.some((n) => n.step_name === '__plan__' && n.status === JobStatus.RUNNING)).toBe(false);
  });

  it('is not sent again when the first step restarts after a crash', async () => {
    const notifications = await run(
      GROUPED,
      [
        { step: 'check', result: { ok: 1 } },
        { step: 'off', result: {} },
      ],
      { status: JobStatus.RUNNING, started_at: 100 },
      { check: { status: JobStatus.RUNNING, started_at: 100, attempt: 0 } },
    );

    expect(notifications.some((n) => n.step_name === '__plan__' && n.status === JobStatus.RUNNING)).toBe(false);
    expect(notifications.filter((n) => n.step_name === 'check').map((n) => n.status)).toEqual([
      JobStatus.RUNNING,
      JobStatus.COMPLETED,
    ]);
  });

  it('takes the order from the plan and the groups from the saga', () => {
    const plan = makePlan([makeStep('off'), makeStep('check'), makeStep('extra', { operation: '' })]);

    expect(buildPlanManifest(plan, GROUPED)).toEqual({
      steps: [
        { step_name: 'off', operation: 'off', group: 'power_cycle' },
        { step_name: 'check', operation: 'check', group: 'prepare' },
        { step_name: 'extra', operation: null, group: null },
      ],
    });
  });
});

describe('isUnstartedPlan', () => {
  it('holds only while every step is pending on its first attempt', () => {
    expect(isUnstartedPlan(makePlan([makeStep('check'), makeStep('off')]))).toBe(true);
    expect(isUnstartedPlan(makePlan([makeStep('check'), makeStep('off', { attempt: 1 })]))).toBe(false);
    expect(isUnstartedPlan(makePlan([makeStep('check', { status: JobStatus.COMPLETED }), makeStep('off')]))).toBe(
      false,
    );
  });
});

describe('saga step groups', () => {
  it.each([ENRICH_VIA_PXE_SAGA, PROVISION_SAGA])('leaves no step of $name ungrouped', (saga) => {
    expect(saga.steps.filter((step) => step.group === undefined).map((step) => step.name)).toEqual([]);
  });

  it('groups enrich_via_pxe into prepare, power cycle and network boot', () => {
    expect(ENRICH_VIA_PXE_SAGA.steps.map((step) => [step.name, step.group])).toEqual([
      ['redfish_reliable_boot', 'prepare'],
      ['resolve_pxe_macs', 'prepare'],
      ['ensure_lanplus_access', 'prepare'],
      ['validate_ipmi', 'prepare'],
      ['power_off', 'power_cycle'],
      ['verify_power_off', 'power_cycle'],
      ['set_boot_device', 'power_cycle'],
      ['verify_boot_device', 'power_cycle'],
      ['power_on', 'power_cycle'],
      ['verify_power_on', 'power_cycle'],
      ['wait_for_dhcp_offer', 'network_boot'],
      ['wait_for_ipxe_chain', 'network_boot'],
      ['wait_for_live_contact', 'network_boot'],
    ]);
  });

  it('groups provision in run order', () => {
    expect([...new Set(PROVISION_SAGA.steps.map((step) => step.group))]).toEqual([
      'prepare',
      'power_cycle',
      'network_boot',
      'live_setup',
      'wipe',
      'install',
      'restart_os',
      'finish',
    ]);
    expect(PROVISION_SAGA.steps.filter((step) => step.group === 'install').map((step) => step.name)).toEqual([
      'prepare_storage',
      'deploy_os',
      'arm_custom_ipxe_boot',
    ]);
  });
});
