import { describe, expect, it, vi } from 'vitest';

import type { ConnectionRegistry } from '@repo/agent-channel-server';
import type { LiveAgentSignals } from '@repo/hub-zctrl-protocol';
import { BOOT_CODE } from '@repo/utils';
import type { LifecyclePlan } from '../../saga-framework/plan.types';
import { PlanCancelled } from '../../saga-framework/saga-runner.service';
import type { SagaContext } from '../../saga-framework/saga.types';
import { JobStatus } from '../../saga-framework/state.types';
import {
  HydraOsLiveReadinessService,
  type HydraOsLiveReadinessDiagnostic,
  type HydraOsLiveReadinessTiming,
} from '../hydraos-live-readiness.service';
import { waitForHydraOsLiveOrThrow } from '../hydraos-live-wait';
import { LiveCauseDiagnosticFactory, type LiveCauseDiagnosticFactoryLike } from '../live-cause.diagnostic';
import { HydraOsLiveNotReadyError } from '../hydraos-live-readiness.service';

const PLAN = 'plan-1';
const DEVICE = 'device-1';

function plan(status: JobStatus): LifecyclePlan {
  return {
    plan_id: PLAN,
    device_id: DEVICE,
    job_class: 'commission',
    status,
    created_at: 1_000,
    started_at: 1_000,
    completed_at: null,
    error: null,
    metadata: {},
    steps: [],
  };
}

function ctx(): Pick<SagaContext, 'jobId' | 'deviceId' | 'planId' | 'stepName' | 'publishDeadline' | 'payload'> {
  return { jobId: 'job-1', deviceId: DEVICE, planId: PLAN, stepName: 'wait_for_brokkr_live', payload: {} };
}

function causes(): LiveCauseDiagnosticFactoryLike {
  const diagnostic: HydraOsLiveReadinessDiagnostic = { ok: false, inconclusive: true };
  return { create: () => async () => diagnostic };
}

function timing(): HydraOsLiveReadinessTiming {
  let clock = 0;
  return {
    initialDelaySeconds: 0,
    maxWaitSeconds: 600,
    pollIntervalSeconds: 5,
    now: () => clock,
    sleep: async (seconds: number) => {
      clock += seconds;
    },
  };
}

function harness(isConnected: () => boolean) {
  const registry = { isConnected: vi.fn(isConnected) } as unknown as ConnectionRegistry;
  const logger = { info: vi.fn(async () => {}), error: vi.fn(async () => {}), warning: vi.fn(async () => {}) };
  const factory = {
    create: async (jobId: string) => new HydraOsLiveReadinessService(jobId, registry, logger, timing()),
  };
  return { registry, logger, factory };
}

describe('waitForHydraOsLiveOrThrow', () => {
  it('fails with PXE-118 at the agent stage minutes after the iso fetch instead of waiting out the window', async () => {
    const isoAtMs = 1_000_000 + 60_000;
    let clock = 0;
    const registry = { isConnected: vi.fn(() => false) } as unknown as ConnectionRegistry;
    const logger = { info: vi.fn(async () => {}), error: vi.fn(async () => {}), warning: vi.fn(async () => {}) };
    const factory = {
      create: async (jobId: string) =>
        new HydraOsLiveReadinessService(jobId, registry, logger, {
          initialDelaySeconds: 0,
          maxWaitSeconds: 1800,
          now: () => clock,
          sleep: async (seconds: number) => {
            clock += seconds;
          },
        }),
    };
    const markers: Record<string, string> = {
      'ipxe:chain:00:11:22:33:44:55': JSON.stringify({
        atMs: 1_000_000 + 10_000,
        deviceId: DEVICE,
        flavor: 'full',
        flavorReason: 'server',
        kernelNetwork: 'static',
        kernelIp: '10.20.30.40',
        casperParams: 0,
        jobId: PLAN,
      }),
      'discovery:fetch:00:11:22:33:44:55': JSON.stringify({ atMs: 1_000_000 + 20_000, file: 'initrd.img' }),
      [`discovery:iso:${DEVICE}`]: JSON.stringify({ atMs: isoAtMs }),
    };
    const store = {
      get: async (key: string) => markers[key] ?? null,
      hgetall: async () => ({}),
      scan: async (pattern: string) => Object.keys(markers).filter((key) => key.startsWith(pattern.slice(0, -1))),
    };
    const getPlan = async () => plan(JobStatus.RUNNING);
    const causes = new LiveCauseDiagnosticFactory(
      store,
      () => ({ getPlan }),
      () => isoAtMs + clock * 1000,
      () => 300,
    );

    const wait = waitForHydraOsLiveOrThrow(factory, causes, () => ({ getPlan }), logger, ctx());

    await expect(wait).rejects.toBeInstanceOf(HydraOsLiveNotReadyError);
    await expect(wait).rejects.toMatchObject({ stepResult: { reason: { code: 'PXE-118', stage: 'agent' } } });
    expect(clock).toBeGreaterThanOrEqual(300);
    expect(clock).toBeLessThan(400);
  });

  it('ends the wait with PlanCancelled within one poll of the hub cancelling the plan', async () => {
    const { registry, logger, factory } = harness(() => false);
    const statuses = [JobStatus.RUNNING, JobStatus.CANCELLED];
    const getPlan = vi.fn(async () => plan(statuses.shift() ?? JobStatus.CANCELLED));

    await expect(
      waitForHydraOsLiveOrThrow(factory, causes(), () => ({ getPlan }), logger, ctx()),
    ).rejects.toBeInstanceOf(PlanCancelled);

    expect(registry.isConnected).toHaveBeenCalledTimes(1);
    expect(getPlan).toHaveBeenCalledTimes(2);
  });

  it('ends the wait with PlanCancelled when the plan no longer exists', async () => {
    const { registry, logger, factory } = harness(() => false);

    await expect(
      waitForHydraOsLiveOrThrow(factory, causes(), () => ({ getPlan: async () => null }), logger, ctx()),
    ).rejects.toThrow(/no longer exists/);

    expect(registry.isConnected).not.toHaveBeenCalled();
  });

  it('keeps waiting and warns when the plan cannot be re-read', async () => {
    let polls = 0;
    const { logger, factory } = harness(() => {
      polls += 1;
      return polls >= 2;
    });
    const getPlan = vi.fn(async () => {
      throw new Error('redis gone');
    });

    await waitForHydraOsLiveOrThrow(factory, causes(), () => ({ getPlan }), logger, ctx());

    expect(polls).toBe(2);
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining('redis gone'), { jobId: 'job-1' });
  });

  it('fails a live OS that stayed without an agent with the signals read at the failure', async () => {
    const { logger, factory } = harness(() => false);
    const cause = { code: BOOT_CODE.liveOsNeverReachedBridge, stage: 'agent' as const, detail: 'no agent' };
    const silent: LiveCauseDiagnosticFactoryLike = {
      create: (_target, onSilence) => async () => {
        onSilence?.({ sinceMs: 5_000, liveIp: '10.9.0.7' });
        return { ok: false, reason: cause };
      },
    };
    const signals: LiveAgentSignals = {
      trigger: 'never_connected',
      since_ms: 5_000,
      live_ip: '10.9.0.7',
      reachable: true,
      session_attempts: 0,
      rejected_attempts: 0,
      bmc_power: 'on',
      rebooted: false,
    };
    const collect = vi.fn(async () => signals);
    const getPlan = async () => plan(JobStatus.RUNNING);

    const wait = waitForHydraOsLiveOrThrow(factory, silent, () => ({ getPlan }), logger, ctx(), () => ({ collect }));

    await expect(wait).rejects.toMatchObject({
      stepResult: { os_ready: false, reason: cause, live_agent_signals: signals },
    });
    expect(collect).toHaveBeenCalledExactlyOnceWith({
      jobId: 'job-1',
      deviceId: DEVICE,
      trigger: 'never_connected',
      sinceMs: 5_000,
      liveIp: '10.9.0.7',
      payload: {},
    });
  });

  it('reads no signals when the live OS never reached the zone controller', async () => {
    const { logger, factory } = harness(() => false);
    const cause = { code: BOOT_CODE.liveOsNoNetwork, stage: 'network' as const, detail: 'no lease' };
    const network: LiveCauseDiagnosticFactoryLike = {
      create: (_target, onSilence) => async () => {
        onSilence?.(null);
        return { ok: false, reason: cause };
      },
    };
    const collect = vi.fn();
    const getPlan = async () => plan(JobStatus.RUNNING);

    const wait = waitForHydraOsLiveOrThrow(factory, network, () => ({ getPlan }), logger, ctx(), () => ({ collect }));

    await expect(wait).rejects.toMatchObject({ stepResult: { os_ready: false, reason: cause } });
    await expect(wait).rejects.not.toHaveProperty('stepResult.live_agent_signals');
    expect(collect).not.toHaveBeenCalled();
  });

  it('polls without re-reading anything when no plan reader is bound', async () => {
    let polls = 0;
    const { logger, factory } = harness(() => {
      polls += 1;
      return polls >= 3;
    });

    await waitForHydraOsLiveOrThrow(factory, causes(), () => null, logger, ctx());

    expect(polls).toBe(3);
    expect(logger.warning).not.toHaveBeenCalled();
  });
});
