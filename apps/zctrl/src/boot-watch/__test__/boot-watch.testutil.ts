import { vi } from 'vitest';

import { deviceRecord } from '../../common/redis/hub-wire-keys';
import { lookupKey } from '../../device-record/device-record.service';
import { sealedBmcPayload } from '../../oob/steps/__test__/sealed-bmc.testutil';
import { makePlan } from '../../saga-framework/__test__/saga-harness';
import type { LifecyclePlan } from '../../saga-framework/plan.types';
import type { SagaContext } from '../../saga-framework/saga.types';
import { JobStatus } from '../../saga-framework/state.types';
import type { BootMarkerStoreWithWrite } from '../boot-marker-reader';
import { BootWaitFailed, type BootWaitDeps, type BootWaitTiming } from '../boot-wait';

export const BMC_IP = '10.0.0.5';
export const MAC = 'aa:bb:cc:dd:ee:01';
export const SYSTEM_UUID = '9824ba56-e2b5-5aac-a051-9c545ac4df92';
export const DEVICE_ID = 'device-1';
export const CLAIMING_DEVICE_ID = 'device-2';
export const POWERED_ON_AT_MS = 1_700_000_000_000;

export const SIM_HANDOFF = {
  flavor: 'light',
  flavorReason: 'default',
  kernelNetwork: 'static',
  kernelIp: '192.168.200.13',
  casperParams: 4,
  jobId: 'plan-9',
};

export interface FakeHset {
  key: string;
  mapping: Record<string, string>;
  ttl: number | undefined;
}

export class FakeMarkerStore implements BootMarkerStoreWithWrite {
  readonly strings = new Map<string, string>();
  readonly hashes = new Map<string, Record<string, string>>();
  readonly hsets: FakeHset[] = [];
  failing: Error | null = null;

  async get(key: string): Promise<string | null> {
    this.throwIfFailing();
    return this.strings.get(key) ?? null;
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    this.throwIfFailing();
    return { ...(this.hashes.get(key) ?? {}) };
  }

  async scan(pattern: string): Promise<string[]> {
    this.throwIfFailing();
    const prefix = pattern.replace(/\*$/, '');
    return [...this.strings.keys(), ...this.hashes.keys()].filter((key) => key.startsWith(prefix));
  }

  async hset(key: string, mapping: Record<string, string>, ttl?: number): Promise<number> {
    this.throwIfFailing();
    this.hashes.set(key, { ...(this.hashes.get(key) ?? {}), ...mapping });
    this.hsets.push({ key, mapping, ttl });
    return Object.keys(mapping).length;
  }

  setJson(key: string, value: unknown): void {
    this.strings.set(key, JSON.stringify(value));
  }

  private throwIfFailing(): void {
    if (this.failing !== null) throw this.failing;
  }
}

export function makeCtx(overrides: Partial<SagaContext> = {}): SagaContext {
  return {
    planId: 'plan-1',
    stepName: 'wait_for_dhcp_offer',
    deviceId: DEVICE_ID,
    payload: { ...sealedBmcPayload(undefined, BMC_IP), boot_device: 'pxe' },
    jobId: 'job-1',
    attempt: 0,
    metadata: {},
    stepResults: { verify_power_on: { verified: true, powered_on_at_ms: POWERED_ON_AT_MS } },
    ...overrides,
  };
}

export interface FakeWait {
  deps: BootWaitDeps;
  plan: { current: LifecyclePlan | null };
  logger: { info: ReturnType<typeof vi.fn>; warning: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
  now: () => number;
  sleeps: number[];
}

export function makeWait(timing: Partial<BootWaitTiming> = {}, onSleep?: (count: number) => void): FakeWait {
  let nowMs = POWERED_ON_AT_MS + 10_000;
  const sleeps: number[] = [];
  const plan = { current: makePlan([], { plan_id: 'plan-1', status: JobStatus.RUNNING }) as LifecyclePlan | null };
  const logger = { info: vi.fn(async () => {}), warning: vi.fn(async () => {}), error: vi.fn(async () => {}) };
  const deps: BootWaitDeps = {
    plans: () => ({ getPlan: async () => plan.current }),
    logger,
    timing: {
      now: () => nowMs,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        nowMs += ms;
        onSleep?.(sleeps.length);
      },
      pollIntervalMs: 1_000,
      ...timing,
    },
    shutdownSignal: () => undefined,
  };
  return { deps, plan, logger, now: () => nowMs, sleeps };
}

export function decisionHash(outcome: string, atMs: number, mode?: 'PROXY' | 'AUTHORITATIVE'): Record<string, string> {
  return { outcome, at: String(atMs), ...(mode === undefined ? {} : { mode }) };
}

export async function failure(promise: Promise<unknown>): Promise<BootWaitFailed> {
  const thrown = await promise.then(() => null).catch((error: unknown) => error);
  if (!(thrown instanceof BootWaitFailed)) throw new Error(`expected BootWaitFailed, got ${String(thrown)}`);
  return thrown;
}

export function recordDevice(
  store: FakeMarkerStore,
  deviceId: string,
  options: { placeholder?: boolean; systemUuid?: string } = {},
): void {
  store.setJson(deviceRecord(deviceId), {
    status: 'ok',
    value: { id: deviceId, is_placeholder: options.placeholder ?? false },
    written_at: POWERED_ON_AT_MS - 3_600_000,
    request_id: null,
  });
  if (options.systemUuid !== undefined) store.strings.set(lookupKey('system_uuid', options.systemUuid), deviceId);
}
