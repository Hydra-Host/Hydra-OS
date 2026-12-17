import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { defineSaga } from '../define-saga';
import type { SagaContext, SagaStepDef } from '../saga.types';

const payloadSchema = z
  .object({
    device_id: z.string(),
    boot_target: z.string().default('os'),
  })
  .strict();

function contextWith(payload: Record<string, unknown>): SagaContext {
  return {
    planId: 'plan-1',
    stepName: 'read',
    deviceId: 'device-1',
    payload,
    jobId: 'plan-1',
    attempt: 0,
    metadata: { saga_name: 'reboot' },
    stepResults: {},
  };
}

describe('defineSaga', () => {
  it('keeps the name, the schema and every step fact', () => {
    const saga = defineSaga({
      name: 'reboot',
      payloadSchema,
      steps: [
        { name: 'read', operation: 'Read', execute: async () => ({}) },
        {
          name: 'retry',
          execute: async () => ({}),
          maxAttempts: 2,
          recovery: [{ rewindTo: 'read', description: 'Re-read' }],
        },
      ],
    });

    expect(saga.name).toBe('reboot');
    expect(saga.payloadSchema).toBe(payloadSchema);
    expect(saga.steps.map((step) => [step.name, step.operation, step.maxAttempts, step.recovery])).toEqual([
      ['read', 'Read', undefined, undefined],
      ['retry', undefined, 2, [{ rewindTo: 'read', description: 'Re-read' }]],
    ]);
  });

  it('keeps the group of each step', () => {
    const saga = defineSaga({
      name: 'reboot',
      payloadSchema,
      steps: [
        { name: 'read', group: 'prepare', execute: async () => ({}) },
        { name: 'retry', execute: async () => ({}) },
      ],
    });

    expect(saga.steps.map((step) => [step.name, step.group])).toEqual([
      ['read', 'prepare'],
      ['retry', undefined],
    ]);
  });

  it('keeps every member of a step and replaces only its execute', () => {
    const step: SagaStepDef<z.output<typeof payloadSchema>> = {
      name: 'retry',
      operation: 'Retry',
      group: 'prepare',
      execute: async () => ({}),
      recovery: [{ rewindTo: 'read', description: 'Re-read' }],
      maxAttempts: 2,
      encryptResult: true,
    };

    const saga = defineSaga({ name: 'reboot', payloadSchema, steps: [step] });

    expect(Object.keys(saga.steps[0]).sort()).toEqual(Object.keys(step).sort());
    expect(saga.steps[0].encryptResult).toBe(true);
    expect(saga.steps[0].execute).not.toBe(step.execute);
  });

  it('hands each step the parsed payload with schema defaults applied', async () => {
    const seen: string[] = [];
    const saga = defineSaga({
      name: 'reboot',
      payloadSchema,
      steps: [
        {
          name: 'read',
          execute: async (ctx) => {
            seen.push(ctx.payload.boot_target);
            return {};
          },
        },
      ],
    });

    await saga.steps[0].execute(contextWith({ device_id: 'device-1' }));

    expect(seen).toEqual(['os']);
  });

  it('fails the step on a payload the schema rejects', async () => {
    const saga = defineSaga({ name: 'reboot', payloadSchema, steps: [{ name: 'read', execute: async () => ({}) }] });

    await expect(saga.steps[0].execute(contextWith({ device_id: 'device-1', extra: true }))).rejects.toThrow(
      /Unrecognized key/,
    );
  });

  it('passes every other context field through unchanged', async () => {
    const seen: Omit<SagaContext, 'payload'>[] = [];
    const saga = defineSaga({
      name: 'reboot',
      payloadSchema,
      steps: [
        {
          name: 'read',
          execute: async ({ payload: _payload, ...rest }) => {
            seen.push(rest);
            return {};
          },
        },
      ],
    });
    const { payload: _sent, ...expected } = contextWith({ device_id: 'device-1' });

    await saga.steps[0].execute(contextWith({ device_id: 'device-1' }));

    expect(seen).toEqual([expected]);
  });
});
