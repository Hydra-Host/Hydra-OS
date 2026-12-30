import { describe, expect, it, vi } from 'vitest';

import {
  HydraOsLiveNotReadyError,
  type HydraOsLiveReadinessDiagnostic,
  type LiveCause,
  type WaitForHydraOsLiveOptions,
} from '../../../hydraos-live/hydraos-live-readiness.service';
import type { LiveCauseDiagnosticFactoryLike } from '../../../hydraos-live/live-cause.diagnostic';
import type { SagaContext } from '../../../saga-framework/saga.types';
import { PcWaitForOsStep } from '../pc-wait-for-os.step';

const CAUSE: LiveCause = { code: 'PXE-118', stage: 'agent', detail: 'no agent session followed' };

function makeLogger() {
  return {
    info: vi.fn(async () => undefined),
    warning: vi.fn(async () => undefined),
    error: vi.fn(async () => undefined),
  };
}

function makeFactory(ready: boolean) {
  const waitForHydraOsLive = vi.fn(async (_deviceId: string, _opts?: WaitForHydraOsLiveOptions) => ready);
  const factory = { create: vi.fn(async () => ({ waitForHydraOsLive })) };
  return { factory, waitForHydraOsLive };
}

function makeCauses() {
  const diagnostic: HydraOsLiveReadinessDiagnostic = { ok: false, inconclusive: true, reason: CAUSE };
  const check = vi.fn(async () => diagnostic);
  const causes: LiveCauseDiagnosticFactoryLike & { create: ReturnType<typeof vi.fn> } = {
    create: vi.fn(() => check),
  };
  return { causes, check };
}

function makeCtx(overrides: Partial<SagaContext> = {}): SagaContext {
  return {
    planId: 'plan-1',
    stepName: 'wait_for_os',
    deviceId: 'device-1',
    payload: { boot_target: 'brokkr_live' },
    jobId: 'job-1',
    attempt: 1,
    metadata: {},
    stepResults: {},
    ...overrides,
  };
}

describe('PcWaitForOsStep.execute', () => {
  it('skips when the boot target is not brokkr_live', async () => {
    const { factory } = makeFactory(true);
    const step = new PcWaitForOsStep(factory, makeLogger(), makeCauses().causes, () => null);

    const result = await step.execute(makeCtx({ payload: {} }));

    expect(result).toEqual({ skipped: true, reason: 'boot_target is os' });
    expect(factory.create).not.toHaveBeenCalled();
  });

  it('hands the wait the live-cause diagnostic and the deadline sink', async () => {
    const { factory, waitForHydraOsLive } = makeFactory(true);
    const { causes, check } = makeCauses();
    const publishDeadline = vi.fn(async () => {});
    const step = new PcWaitForOsStep(factory, makeLogger(), causes, () => null);

    const result = await step.execute(makeCtx({ publishDeadline }));

    expect(result).toEqual({ os_ready: true });
    expect(causes.create).toHaveBeenCalledWith({ deviceId: 'device-1', planId: 'plan-1' }, expect.any(Function));
    expect(waitForHydraOsLive).toHaveBeenCalledWith('device-1', {
      diagnosticCheck: check,
      publishDeadline,
      beforePoll: expect.any(Function),
    });
  });

  it('throws the named cause in the message and the step result when the OS does not become ready', async () => {
    const { factory } = makeFactory(false);
    const step = new PcWaitForOsStep(factory, makeLogger(), makeCauses().causes, () => null);

    const failure = await step
      .execute(makeCtx())
      .then(() => null)
      .catch((thrown: unknown) => thrown);

    expect(failure).toBeInstanceOf(HydraOsLiveNotReadyError);
    if (!(failure instanceof HydraOsLiveNotReadyError)) throw new Error('unexpected');
    expect(failure.message).toBe('Hydra OS Live did not become ready: PXE-118 (agent): no agent session followed');
    expect(failure.stepResult).toEqual({ os_ready: false, reason: CAUSE });
  });
});
