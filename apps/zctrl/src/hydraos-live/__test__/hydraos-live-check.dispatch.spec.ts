// proves the live check and the dispatcher give the same answer for an agent session that another plan booted.
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';

import { AgentNotConnected, ConnectionRegistry, Dispatcher, type SessionIntegrityMode } from '@repo/agent-channel-server';

import { buildSessionBootPort } from '../../auth/session-boot.adapter';
import { ContextLogger } from '../../logger/logger.service';
import type { SagaContext } from '../../saga-framework/saga.types';
import { HydraOsLiveModule } from '../hydraos-live.module';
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

const logger = {
  debug: async () => undefined,
  info: async () => undefined,
  warning: async () => undefined,
  warn: async () => undefined,
  error: async () => undefined,
};

async function makeRig(options: { sessionPlanId: string | null; integrity: SessionIntegrityMode; intent?: boolean }) {
  const registry = new ConnectionRegistry();
  await registry.register('dev-1', { bootId: 'boot-1', planId: options.sessionPlanId });
  const port = buildSessionBootPort(
    { currentBoot: async () => ({ bootId: 'boot-1', planId: options.sessionPlanId, revoked: false }) },
    { sessionIntegrityMode: options.integrity, allowUnboundSessions: true },
    async () =>
      options.intent === false ? null : { kind: 'provision', plan_id: 'plan-1', not_after: '2999-01-01T00:00:00Z' },
  );
  const publisher = {
    tryGetTerminalResult: vi.fn(async () => null),
    deleteTerminalResult: vi.fn(async () => undefined),
    getDispatchMeta: vi.fn(async () => null),
    getProgress: vi.fn(async () => null),
    publishDispatchMeta: vi.fn(async () => undefined),
    awaitResult: vi.fn(async () => Buffer.alloc(0)),
  };
  const dispatcher = new Dispatcher(
    registry,
    publisher,
    logger,
    { expectedVersion: () => '', triggerUpgrade: () => undefined },
    port,
  );

  @Global()
  @Module({
    providers: [
      { provide: ContextLogger, useValue: logger },
      { provide: ConnectionRegistry, useValue: registry },
      { provide: Dispatcher, useValue: dispatcher },
    ],
    exports: [ContextLogger, ConnectionRegistry, Dispatcher],
  })
  class AgentChannelStubModule {}

  const moduleRef = await Test.createTestingModule({ imports: [AgentChannelStubModule, HydraOsLiveModule] }).compile();
  return { step: moduleRef.get(HydraOsLiveCheckStep), dispatcher };
}

describe('HydraOsLiveCheckStep with the dispatcher of the zone controller', () => {
  it.each([null, 'plan-other'])(
    'is not ready when the dispatcher refuses the live session of plan %s',
    async (sessionPlanId) => {
      const { step, dispatcher } = await makeRig({ sessionPlanId, integrity: 'enforce' });

      await expect(dispatcher.dispatch('dev-1', 'collection.architecture', {})).rejects.toBeInstanceOf(AgentNotConnected);
      expect(await step.execute(ctx)).toEqual({ ready: false, reason: 'session_refused' });
    },
  );

  it('is ready for the session that the boot of the plan opened', async () => {
    const { step } = await makeRig({ sessionPlanId: 'plan-1', integrity: 'enforce' });

    expect(await step.execute(ctx)).toEqual({ ready: true });
  });

  it.each([
    { integrity: 'observe', intent: true },
    { integrity: 'enforce', intent: false },
  ] as const)(
    'keeps the session of another plan when the dispatcher accepts it, integrity $integrity and intent $intent',
    async ({ integrity, intent }) => {
      const { step } = await makeRig({ sessionPlanId: null, integrity, intent });

      expect(await step.execute(ctx)).toEqual({ ready: true, session_of_other_plan: true });
    },
  );
});
