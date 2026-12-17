import { UnrecoverableError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { JobStatus } from '../../saga-framework/state.types.js';
import { SagaPayloadInvalid, UnknownSagaWorkflow } from '../bullmq.types.js';
import {
  BullmqProcessorService,
  type InboundEnvelopeOpener,
  type JobHandler,
  type LifecycleNotifications,
  type LifecyclePlanFailure,
  type ProcessableJob,
} from '../handlers.service.js';
import { buildResultPayload } from '../results.payloads.js';
import { validateSagaPayload } from '../saga-payload-validate.js';

const SILENT = { info: async () => {}, warning: async () => {}, error: async () => {} };
const PASSTHROUGH: InboundEnvelopeOpener = {
  async open(job) {
    return { payload: job.data, createdAtMs: Date.now(), isZctrlLocal: false };
  },
};

function sagaJob(sagaName: string): ProcessableJob<Record<string, unknown>> {
  return {
    id: 'job-1',
    name: 'saga.run',
    data: { plan_id: 'plan-1', saga_name: sagaName, payload: { device_id: 'device-1' } },
    queue: { name: 'lifecycle', opts: {} },
    scripts: { moveToDelayed: async () => {} },
  };
}

function processor(handler: JobHandler, planManager: LifecyclePlanFailure, notifications: LifecycleNotifications) {
  return new BullmqProcessorService(
    { 'saga.run': handler },
    PASSTHROUGH,
    SILENT,
    { lockWaitWarningSeconds: 60, lockWaitHardCapSeconds: 0, lockLostRedelaySeconds: 90, agentWaitHardCapSeconds: 0 },
    { get: async () => null, set: async () => undefined, delete: async () => 0 },
    planManager,
    notifications,
  );
}

describe('pre-plan rejections', () => {
  it('throws SagaPayloadInvalid, an unrecoverable error, for a payload the schema rejects', () => {
    const schema = z.object({ device_id: z.string() }).strict();

    expect(() => validateSagaPayload('provision', { device_id: 1 }, schema)).toThrow(SagaPayloadInvalid);
    expect(() => validateSagaPayload('provision', { device_id: 1 }, schema)).toThrow(UnrecoverableError);
    expect(() => validateSagaPayload('provision', { device_id: 1 }, schema)).toThrow(
      /Invalid payload for saga 'provision'/,
    );
  });

  it('reports an invalid payload to the hub at once as an untouched plan failure', async () => {
    const notifyStepTransition = vi.fn<LifecycleNotifications['notifyStepTransition']>(async () => undefined);
    const service = processor(
      async () => {
        throw new SagaPayloadInvalid('provision', 'device_id: Expected string, received number');
      },
      { failPlan: async () => undefined, getPlan: async () => null },
      { notifyStepTransition },
    );

    await expect(service.process(sagaJob('provision'), 'token')).rejects.toBeInstanceOf(SagaPayloadInvalid);

    expect(notifyStepTransition).toHaveBeenCalledTimes(1);
    expect(notifyStepTransition.mock.calls[0][0]).toMatchObject({
      planId: 'plan-1',
      stepName: '__plan__',
      status: JobStatus.FAILED,
      error: "Invalid payload for saga 'provision': device_id: Expected string, received number",
      hardwareTouched: false,
      result: { error_code: 'payload_invalid', retryable: false, saga: 'provision' },
    });
  });

  it('reports touched when the persisted plan records that a mutating step ran', async () => {
    const notifyStepTransition = vi.fn<LifecycleNotifications['notifyStepTransition']>(async () => undefined);
    const service = processor(
      async () => {
        throw new SagaPayloadInvalid('provision', 'bad');
      },
      { failPlan: async () => undefined, getPlan: async () => ({ metadata: { hardware_touched: true } }) },
      { notifyStepTransition },
    );

    await expect(service.process(sagaJob('provision'), 'token')).rejects.toBeInstanceOf(SagaPayloadInvalid);

    expect(notifyStepTransition.mock.calls[0][0].hardwareTouched).toBe(true);
  });

  it('still reports the plan failure, without hardware_touched, when the plan read fails', async () => {
    const notifyStepTransition = vi.fn<LifecycleNotifications['notifyStepTransition']>(async () => undefined);
    const service = processor(
      async () => {
        throw new SagaPayloadInvalid('provision', 'bad');
      },
      {
        failPlan: async () => undefined,
        getPlan: async () => {
          throw new Error('redis connection lost');
        },
      },
      { notifyStepTransition },
    );

    await expect(service.process(sagaJob('provision'), 'token')).rejects.toBeInstanceOf(SagaPayloadInvalid);

    expect(notifyStepTransition).toHaveBeenCalledTimes(1);
    expect(notifyStepTransition.mock.calls[0][0]).toMatchObject({ stepName: '__plan__', status: JobStatus.FAILED });
    expect(notifyStepTransition.mock.calls[0][0]).not.toHaveProperty('hardwareTouched');
  });

  it('omits hardware_touched when the processor has no plan reader', async () => {
    const notifyStepTransition = vi.fn<LifecycleNotifications['notifyStepTransition']>(async () => undefined);
    const service = processor(
      async () => {
        throw new UnknownSagaWorkflow('not_a_saga');
      },
      { failPlan: async () => undefined },
      { notifyStepTransition },
    );

    await expect(service.process(sagaJob('not_a_saga'), 'token')).rejects.toBeInstanceOf(UnknownSagaWorkflow);

    expect(notifyStepTransition.mock.calls[0][0]).not.toHaveProperty('hardwareTouched');
  });

  it('puts hardware_touched beside the error message only when there is an error', () => {
    const base = {
      plan_id: 'plan-1',
      step_name: '__plan__',
      status: 'failed',
      device_id: 'device-1',
      zone_prefix: 'zone-1',
      action_type: 'provision',
      timestamp: 1,
    };

    expect(buildResultPayload({ ...base, error: 'boom', hardware_touched: false }).error).toEqual({
      message: 'boom',
      hardware_touched: false,
    });
    expect(buildResultPayload({ ...base, error: 'boom' }).error).toEqual({ message: 'boom' });
    expect(buildResultPayload({ ...base, hardware_touched: true }).error).toBeNull();
  });
});
