import { JobType, LifecycleJobPhase, RequestSource, TeeCapability } from '@repo/database';
import type { JobResultEnvelope } from '@repo/hub-zctrl-protocol';
import { LifecycleJobRecord } from '@repo/lifecycle';
import { vi } from 'vitest';

let storedPhase: LifecycleJobPhase = LifecycleJobPhase.REQUESTED;

/** The phase the mock database holds for the job under test: jobAt sets it, a save updates it, a test can move it to stage a concurrent writer. */
export function setStoredPhase(phase: LifecycleJobPhase): void {
  storedPhase = phase;
}

export function makeMockClient() {
  let row: Record<string, unknown> = {};
  const client = {
    $queryRaw: vi.fn(async () => [{ phase: storedPhase }]),
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(client)),
    lifecycleJob: {
      create: vi.fn((args: { data: Record<string, unknown> }) => {
        row = {
          deploymentId: null,
          scheduledAt: null,
          dispatchedAt: null,
          phoneHomeDeadline: null,
          linkedJobId: null,
          deferredBy: null,
          error: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...args.data,
        };
        return row;
      }),
      update: vi.fn((args: { data: Record<string, unknown> }) => {
        row = { ...row, ...args.data, updatedAt: new Date() };
        storedPhase = Object.values(LifecycleJobPhase).find((phase) => phase === args.data.phase) ?? storedPhase;
        return row;
      }),
    },
  };
  return client;
}

export function jobAt(phase: LifecycleJobPhase, jobType: JobType = JobType.Provision): LifecycleJobRecord {
  storedPhase = phase;
  return LifecycleJobRecord.build({
    id: 'job-1',
    jobType,
    phase,
    deviceId: 'device-1',
    deploymentId: 'dep-1',
    organizationId: 'org-1',
    performedBy: 'user-1',
    source: RequestSource.API,
    payload: {},
  });
}

export const JOB_BLOCKED_DETAIL = 'waiting for device lock held by provision';

export function jobBlockedResult(over: Partial<JobResultEnvelope> = {}): JobResultEnvelope {
  return {
    plan_id: 'job-1',
    step_name: 'lock_wait',
    operation: null,
    status: 'blocked',
    device_id: '123',
    zone_prefix: 'z',
    event_type: 'job_blocked',
    action_type: 'reboot',
    result: {
      lock_wait: {
        lock_key: 'device:123',
        attempts: 4,
        holder_plan_id: 'plan-holder',
        holder_saga_name: 'provision',
      },
      holder_saga_name: 'provision',
    },
    error: null,
    attempt: 0,
    timestamp: Date.now() / 1000,
    ...over,
  };
}

export type TeeRequestFragment = { tee?: boolean; operatingSystemSlug?: string; customizations?: string[] };

export const teeRequests: { name: string; request: TeeRequestFragment }[] = [
  { name: 'the tee flag', request: { tee: true } },
  { name: 'a tee base variant', request: { operatingSystemSlug: 'ubuntu-noble-tee' } },
  { name: 'the tee-setup layer', request: { customizations: ['tee-setup'] } },
];

export const ineligibleDevices: { name: string; gpuModel: string | null; teeCapable: TeeCapability }[] = [
  { name: 'a capable host whose first gpu is an A100', gpuModel: 'NVIDIA A100', teeCapable: TeeCapability.TRUE },
  { name: 'a capable host whose first gpu is a GB200', gpuModel: 'NVIDIA GB200', teeCapable: TeeCapability.TRUE },
  { name: 'an H100 host that is not verified capable', gpuModel: 'NVIDIA H100', teeCapable: TeeCapability.PATCH },
  { name: 'a host without a gpu that is not capable', gpuModel: null, teeCapable: TeeCapability.FALSE },
];
