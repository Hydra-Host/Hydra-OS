// proves the result trust setting, the two boot checks and the guard, with fake readers and a fake registry.
import { describe, expect, it, vi } from 'vitest';

import { AgentNotConnected, ConnectionRegistry } from '@repo/agent-channel-server';

import {
  SagaBootGuard,
  checkBootAtDispatch,
  checkBootAtResult,
  describeResultTrustMode,
  registrySessionBootReader,
  resolveResultTrustMode,
  type BootGuardContext,
  type SessionBoot,
} from '../saga-boot';
import { NonRetryableSagaError } from '../saga-runner.service';
import { makeBootReader, PLAN_SESSION } from './boot-guard.fixture';

const ctx = (stepResults: Record<string, unknown> = {}): BootGuardContext => ({
  planId: 'plan-1',
  deviceId: 'dev-1',
  stepName: 'wipe_disks',
  jobId: 'job-1',
  stepResults,
});

function guardOf(reader: ReturnType<typeof makeBootReader>, mode: 'observe' | 'enforce') {
  const logger = { warning: vi.fn(async (_message: string) => undefined) };
  return { guard: new SagaBootGuard(reader, mode, logger), logger };
}

describe('resolveResultTrustMode', () => {
  it('defaults to observe', () => {
    expect(resolveResultTrustMode({})).toBe('observe');
  });
  it('reads enforce in any case with spaces', () => {
    expect(resolveResultTrustMode({ HYDRAOS_RESULT_TRUST_MODE: '  EnForce ' })).toBe('enforce');
  });
  it('gives observe for another value', () => {
    expect(resolveResultTrustMode({ HYDRAOS_RESULT_TRUST_MODE: 'enforced' })).toBe('observe');
  });
});

describe('describeResultTrustMode', () => {
  it('describes the default with no warning', () => {
    expect(describeResultTrustMode({})).toEqual({ info: 'result trust mode: observe', warning: null });
  });
  it('warns for an unknown value', () => {
    expect(describeResultTrustMode({ HYDRAOS_RESULT_TRUST_MODE: 'enforced' })).toEqual({
      info: 'result trust mode: observe',
      warning: 'HYDRAOS_RESULT_TRUST_MODE has the unknown value enforced, using observe',
    });
  });
});

describe('checkBootAtDispatch', () => {
  it('orders no_session, no_boot_id, plan_mismatch', () => {
    expect(checkBootAtDispatch(null, 'plan-1')).toBe('no_session');
    expect(checkBootAtDispatch({ bootId: null, planId: 'other', connectedAt: 1 }, 'plan-1')).toBe('no_boot_id');
    expect(checkBootAtDispatch({ bootId: 'b', planId: 'other', connectedAt: 1 }, 'plan-1')).toBe('plan_mismatch');
    expect(checkBootAtDispatch(PLAN_SESSION, 'plan-1')).toBeNull();
  });
});

describe('checkBootAtResult', () => {
  const same: SessionBoot = { bootId: 'boot-1', planId: 'plan-1', connectedAt: 1 };
  const other: SessionBoot = { bootId: 'boot-2', planId: 'plan-1', connectedAt: 2 };
  it('passes with no pinned boot', () => {
    expect(checkBootAtResult(null, [other], null)).toBeNull();
  });
  it('reports a missing session or another boot', () => {
    expect(checkBootAtResult(null, [], 'boot-1')).toBe('boot_changed');
    expect(checkBootAtResult(other, [other], 'boot-1')).toBe('boot_changed');
  });
  it('reports a live session of another boot, null included', () => {
    expect(checkBootAtResult(same, [same, other], 'boot-1')).toBe('boot_changed');
    expect(checkBootAtResult(same, [same, { ...other, bootId: null }], 'boot-1')).toBe('boot_changed');
  });
  it('passes when every session is of the pinned boot', () => {
    expect(checkBootAtResult(same, [same, { ...same, connectedAt: 3 }], 'boot-1')).toBeNull();
  });
});

describe('SagaBootGuard', () => {
  it('warns WOULD REFUSE in observe and returns the boot id', async () => {
    const { guard, logger } = guardOf(makeBootReader({ bootId: 'boot-1', planId: 'other', connectedAt: 1 }), 'observe');
    await expect(guard.begin(ctx())).resolves.toEqual({ bootId: 'boot-1' });
    expect(logger.warning).toHaveBeenCalledWith('WOULD REFUSE wipe_disks result for device dev-1: plan_mismatch', {
      jobId: 'job-1',
    });
  });

  it('stays quiet for plan_mismatch when the live check saw a session of another plan', async () => {
    const { guard, logger } = guardOf(makeBootReader({ bootId: 'boot-1', planId: 'other', connectedAt: 1 }), 'observe');
    await guard.begin(ctx({ brokkr_live_check: { ready: true, session_of_other_plan: true } }));
    expect(logger.warning).not.toHaveBeenCalled();
  });

  it('refuses plan_mismatch in enforce even when the live check saw a session of another plan', async () => {
    const { guard } = guardOf(makeBootReader({ bootId: 'boot-1', planId: 'other', connectedAt: 1 }), 'enforce');
    await expect(
      guard.begin(ctx({ brokkr_live_check: { ready: true, session_of_other_plan: true } })),
    ).rejects.toThrow(new NonRetryableSagaError('result trust: plan_mismatch'));
  });

  it('throws NonRetryableSagaError in enforce for no_boot_id and plan_mismatch', async () => {
    const noBoot = guardOf(makeBootReader({ bootId: null, planId: 'plan-1', connectedAt: 1 }), 'enforce').guard;
    await expect(noBoot.begin(ctx())).rejects.toThrow(new NonRetryableSagaError('result trust: no_boot_id'));
    const otherPlan = guardOf(makeBootReader({ bootId: 'b', planId: 'other', connectedAt: 1 }), 'enforce').guard;
    await expect(otherPlan.begin(ctx())).rejects.toBeInstanceOf(NonRetryableSagaError);
  });

  it('throws AgentNotConnected for no_session in both modes', async () => {
    for (const mode of ['observe', 'enforce'] as const) {
      const error = await guardOf(makeBootReader(null), mode)
        .guard.begin(ctx())
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AgentNotConnected);
      expect(error).not.toBeInstanceOf(NonRetryableSagaError);
    }
  });

  it('confirm applies the same rule for boot_changed', async () => {
    const reader = makeBootReader();
    const { guard, logger } = guardOf(reader, 'observe');
    reader.read.mockReturnValue({ bootId: 'boot-2', planId: 'plan-1', connectedAt: 2 });
    await guard.confirm(ctx(), { bootId: 'boot-1' });
    expect(logger.warning).toHaveBeenCalledTimes(1);

    const enforcing = guardOf(reader, 'enforce').guard;
    await expect(enforcing.confirm(ctx(), { bootId: 'boot-1' })).rejects.toBeInstanceOf(NonRetryableSagaError);
  });

  it('refuse warns in observe and throws in enforce', async () => {
    const observe = guardOf(makeBootReader(), 'observe');
    await observe.guard.refuse(ctx(), 'boot_changed');
    expect(observe.logger.warning).toHaveBeenCalledTimes(1);
    await expect(guardOf(makeBootReader(), 'enforce').guard.refuse(ctx(), 'x')).rejects.toBeInstanceOf(
      NonRetryableSagaError,
    );
  });
});

describe('registry adapters', () => {
  it('reader maps a handle, null and the live handles of the device', async () => {
    const registry = new ConnectionRegistry();
    const first = await registry.register('dev-1', { bootId: 'boot-1', planId: 'plan-1' });
    const second = await registry.register('dev-1', { bootId: 'boot-2', planId: 'plan-1' });
    await registry.register('dev-2', { bootId: 'boot-3', planId: 'plan-1' });
    second.cancelled.set();
    const reader = registrySessionBootReader(registry);
    expect(reader.read('dev-1')).toEqual({ bootId: 'boot-1', planId: 'plan-1', connectedAt: first.connectedAt });
    expect(reader.read('dev-9')).toBeNull();
    expect(await reader.readAll('dev-1')).toEqual([
      { bootId: 'boot-1', planId: 'plan-1', connectedAt: first.connectedAt },
    ]);
  });
});
