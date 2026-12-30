// proves the live check reports a session of another plan as not ready in enforce and as a flagged ready in observe.
import { describe, expect, it, vi } from 'vitest';

import { makeBootReader, PLAN_SESSION } from '../../saga-framework/__test__/boot-guard.fixture';
import type { ResultTrustMode } from '../../saga-framework/saga-boot';
import type { SagaContext } from '../../saga-framework/saga.types';
import { HydraOsLiveCheckStep } from '../steps/hydraos-live-check.step';

const ctx: SagaContext = {
  planId: 'plan-1',
  stepName: 'brokkr_live_check',
  deviceId: 'dev-1',
  payload: {},
  jobId: 'job-1',
  attempt: 1,
  metadata: {},
  stepResults: {},
};

function makeStep(options: {
  session?: typeof PLAN_SESSION | null;
  connected?: boolean;
  probeError?: Error;
  mode?: ResultTrustMode;
  canDispatch?: boolean;
}) {
  const testDeviceConnectivity = vi.fn(async () => {
    if (options.probeError !== undefined) throw options.probeError;
    return { connected: options.connected ?? true };
  });
  const factory = { create: vi.fn(async () => ({ testDeviceConnectivity })) };
  const logger = { info: vi.fn(async (_message: string) => undefined), warning: vi.fn(async (_message: string) => undefined) };
  const reader = makeBootReader(options.session === undefined ? PLAN_SESSION : options.session);
  const dispatcher = { canDispatch: vi.fn(async (_deviceId: string) => options.canDispatch ?? true) };
  return {
    step: new HydraOsLiveCheckStep(factory, logger, reader, options.mode ?? 'observe', dispatcher),
    logger,
    dispatcher,
  };
}

describe('HydraOsLiveCheckStep', () => {
  it.each(['observe', 'enforce'] as const)('is ready for a session of the plan in %s', async (mode) => {
    const { step } = makeStep({ mode });
    expect(await step.execute(ctx)).toEqual({ ready: true });
  });

  it('is not ready with a reason for a session of another plan in enforce', async () => {
    const { step, logger } = makeStep({
      session: { ...PLAN_SESSION, planId: 'plan-other' },
      mode: 'enforce',
    });
    expect(await step.execute(ctx)).toEqual({ ready: false, reason: 'session_of_other_plan' });
    expect(logger.warning.mock.calls[0][0]).toContain('belongs to another plan');
  });

  it('is ready with the flag and one warning for a session of another plan in observe', async () => {
    const { step, logger } = makeStep({ session: { ...PLAN_SESSION, planId: null } });
    expect(await step.execute(ctx)).toEqual({ ready: true, session_of_other_plan: true });
    expect(logger.warning).toHaveBeenCalledTimes(1);
    expect(logger.warning.mock.calls[0][0]).toBe(
      'WOULD REFUSE hydraos_live_check result for device dev-1: plan_mismatch',
    );
  });

  it.each([PLAN_SESSION, { ...PLAN_SESSION, planId: null }])(
    'is not ready when the dispatcher refuses the session of plan $planId in observe',
    async (session) => {
      const { step, logger, dispatcher } = makeStep({ session, canDispatch: false });
      expect(await step.execute(ctx)).toEqual({ ready: false, reason: 'session_refused' });
      expect(dispatcher.canDispatch).toHaveBeenCalledWith('dev-1');
      expect(logger.warning).toHaveBeenCalledTimes(1);
      expect(logger.warning.mock.calls[0][0]).toContain('refused by the dispatcher');
    },
  );

  it('is ready when connected and no session is listed', async () => {
    const { step } = makeStep({ session: null, mode: 'enforce' });
    expect(await step.execute(ctx)).toEqual({ ready: true });
  });

  it('is not ready when the probe fails', async () => {
    const { step } = makeStep({ probeError: new Error('probe down') });
    expect(await step.execute(ctx)).toEqual({ ready: false });
  });
});
