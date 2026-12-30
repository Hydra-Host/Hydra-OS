import { describe, expect, it, vi } from 'vitest';

import {
  HydraOsLiveNotReadyError,
  type HydraOsLiveReadinessDiagnostic,
  type LiveCause,
  type WaitForHydraOsLiveOptions,
} from '../../hydraos-live/hydraos-live-readiness.service';
import type { LiveCauseDiagnosticFactoryLike } from '../../hydraos-live/live-cause.diagnostic';
import type { SagaContext } from '../../saga-framework/saga.types';
import { WaitForHydraOsLiveStep } from '../steps/wait-for-hydraos-live.step';

const CAUSE: LiveCause = { code: 'PXE-117', stage: 'network', detail: 'the kernel booted with ip=dhcp' };

function makeLogger() {
  return { info: vi.fn(async () => undefined), warning: vi.fn(async () => undefined) };
}

function makeFactory(ready: boolean) {
  const waitForHydraOsLive = vi.fn(async (_deviceId: string, _opts?: WaitForHydraOsLiveOptions) => ready);
  const factory = { create: vi.fn(async () => ({ waitForHydraOsLive })) };
  return { factory, waitForHydraOsLive };
}

function makeCauses(reason: LiveCause | null = CAUSE) {
  const diagnostic: HydraOsLiveReadinessDiagnostic = { ok: false, inconclusive: true, ...(reason ? { reason } : {}) };
  const check = vi.fn(async () => diagnostic);
  const causes: LiveCauseDiagnosticFactoryLike & { create: ReturnType<typeof vi.fn> } = {
    create: vi.fn(() => check),
  };
  return { causes, check };
}

function makeCtx(overrides: Partial<SagaContext> = {}): SagaContext {
  return {
    planId: 'plan-1',
    stepName: 'wait_for_brokkr_live',
    deviceId: 'device-1',
    payload: {},
    jobId: 'job-1',
    attempt: 1,
    metadata: {},
    stepResults: {},
    ...overrides,
  };
}

describe('WaitForHydraOsLiveStep.execute', () => {
  it('skips without creating a service when brokkr_live_check already reports ready', async () => {
    const { factory, waitForHydraOsLive } = makeFactory(true);
    const step = new WaitForHydraOsLiveStep(factory, makeLogger(), makeCauses().causes, () => null);

    const result = await step.execute(makeCtx({ stepResults: { brokkr_live_check: { ready: true } } }));

    expect(result).toEqual({ skipped: true, reason: 'Hydra OS Live already running' });
    expect(factory.create).not.toHaveBeenCalled();
    expect(waitForHydraOsLive).not.toHaveBeenCalled();
  });

  it('waits (does not skip) when rewound even if brokkr_live_check is ready', async () => {
    const { factory, waitForHydraOsLive } = makeFactory(true);
    const step = new WaitForHydraOsLiveStep(factory, makeLogger(), makeCauses().causes, () => null);

    const result = await step.execute(
      makeCtx({ metadata: { rewound: true }, stepResults: { brokkr_live_check: { ready: true } } }),
    );

    expect(result).toEqual({ os_ready: true });
    expect(waitForHydraOsLive).toHaveBeenCalledTimes(1);
  });

  it('waits (does not skip) when deploy_os ran even if brokkr_live_check is ready', async () => {
    const { factory, waitForHydraOsLive } = makeFactory(true);
    const step = new WaitForHydraOsLiveStep(factory, makeLogger(), makeCauses().causes, () => null);

    const result = await step.execute(
      makeCtx({ stepResults: { deploy_os: { done: true }, brokkr_live_check: { ready: true } } }),
    );

    expect(result).toEqual({ os_ready: true });
    expect(waitForHydraOsLive).toHaveBeenCalledTimes(1);
  });

  it('hands the wait the live-cause diagnostic for this device and plan plus the deadline sink', async () => {
    const { factory, waitForHydraOsLive } = makeFactory(true);
    const { causes, check } = makeCauses();
    const publishDeadline = vi.fn(async () => {});
    const step = new WaitForHydraOsLiveStep(factory, makeLogger(), causes, () => null);

    const result = await step.execute(makeCtx({ publishDeadline }));

    expect(result).toEqual({ os_ready: true });
    expect(factory.create).toHaveBeenCalledWith('job-1');
    expect(causes.create).toHaveBeenCalledWith({ deviceId: 'device-1', planId: 'plan-1' }, expect.any(Function));
    expect(waitForHydraOsLive).toHaveBeenCalledWith('device-1', {
      diagnosticCheck: check,
      publishDeadline,
      beforePoll: expect.any(Function),
    });
  });

  it('throws the named cause in the message and the step result when the OS does not become ready', async () => {
    const { factory } = makeFactory(false);
    const step = new WaitForHydraOsLiveStep(factory, makeLogger(), makeCauses().causes, () => null);

    const failure = await step
      .execute(makeCtx())
      .then(() => null)
      .catch((thrown: unknown) => thrown);

    expect(failure).toBeInstanceOf(HydraOsLiveNotReadyError);
    if (!(failure instanceof HydraOsLiveNotReadyError)) throw new Error('unexpected');
    expect(failure.message).toBe(
      'Hydra OS Live did not become ready: PXE-117 (network): the kernel booted with ip=dhcp',
    );
    expect(failure.stepResult).toEqual({ os_ready: false, reason: CAUSE });
  });

  it('throws the bare message when the diagnostic names no cause', async () => {
    const { factory } = makeFactory(false);
    const step = new WaitForHydraOsLiveStep(factory, makeLogger(), makeCauses(null).causes, () => null);

    await expect(step.execute(makeCtx())).rejects.toThrow(/^Hydra OS Live did not become ready$/);
  });
});
