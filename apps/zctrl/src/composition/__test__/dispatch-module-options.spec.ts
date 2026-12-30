// proves buildDispatchModuleOptions injects and wires the boot port per token branch, and reads the boot intent from the device record.
// no setup: the token service and the device record cache are fakes.

import { describe, expect, it, vi } from 'vitest';

import { deviceRecord } from '../../common/redis/hub-wire-keys.js';
import { buildDispatchModuleOptions } from '../grpc-server-factory.js';

const REGISTRY_TOKEN = Symbol('registry');
const PUBLISHER_TOKEN = Symbol('publisher');
const TOKENS_TOKEN = Symbol('tokens');
const CACHE_TOKEN = Symbol('cache');

const registry = {};
const publisher = {};

function fakeTokens(current = { bootId: 'boot-1', planId: 'plan-1', revoked: false }) {
  return { currentBoot: vi.fn(async () => current) };
}

function envelope(bootIntent: unknown): string {
  return JSON.stringify({
    status: 'ok',
    value: { id: 'dev-1', bootIntent },
    written_at: 1_700_000_000,
    request_id: null,
  });
}

function fakeCache(raw: string | null) {
  return { get: vi.fn(async (_key: string, _jobId?: string) => raw) };
}

function intentUntil(offsetMs: number) {
  return { kind: 'provision', plan_id: 'plan-9', not_after: new Date(Date.now() + offsetMs).toISOString() };
}

function fullOptions() {
  return buildDispatchModuleOptions({
    connectionRegistryToken: REGISTRY_TOKEN,
    resultPublisherToken: PUBLISHER_TOKEN,
    tokenServiceToken: TOKENS_TOKEN,
    deviceRecordCacheToken: CACHE_TOKEN,
  });
}

describe('buildDispatchModuleOptions', () => {
  it('injects the registry and publisher alone when no token service is named', () => {
    const options = buildDispatchModuleOptions({
      connectionRegistryToken: REGISTRY_TOKEN,
      resultPublisherToken: PUBLISHER_TOKEN,
    });

    expect(options.inject).toEqual([REGISTRY_TOKEN, PUBLISHER_TOKEN]);
  });

  it('adds the token service and then the device record cache in that order', () => {
    const withTokens = buildDispatchModuleOptions({
      connectionRegistryToken: REGISTRY_TOKEN,
      resultPublisherToken: PUBLISHER_TOKEN,
      tokenServiceToken: TOKENS_TOKEN,
    });

    expect(withTokens.inject).toEqual([REGISTRY_TOKEN, PUBLISHER_TOKEN, TOKENS_TOKEN]);
    expect(fullOptions().inject).toEqual([REGISTRY_TOKEN, PUBLISHER_TOKEN, TOKENS_TOKEN, CACHE_TOKEN]);
  });

  it('builds no boot port from the registry and publisher alone', () => {
    const options = buildDispatchModuleOptions({
      connectionRegistryToken: REGISTRY_TOKEN,
      resultPublisherToken: PUBLISHER_TOKEN,
    });

    expect(options.deps(registry, publisher).bootPort).toBeUndefined();
  });

  it('reads the plan from the device record bootIntent through the cache key of the device', async () => {
    const tokens = fakeTokens({ bootId: 'boot-1', planId: 'plan-1', revoked: false });
    const cache = fakeCache(envelope(intentUntil(60_000)));

    const bootPort = fullOptions().deps(registry, publisher, tokens, cache).bootPort;

    expect(await bootPort?.expectedBoot('dev-1')).toEqual({ bootId: 'boot-1', intentPlanId: 'plan-9', revoked: false });
    expect(tokens.currentBoot).toHaveBeenCalledWith('dev-1');
    expect(cache.get).toHaveBeenCalledWith(deviceRecord('dev-1'), '');
  });

  it('passes a revoked boot through without reading the device record', async () => {
    const tokens = fakeTokens({ bootId: 'boot-1', planId: 'plan-1', revoked: true });
    const cache = fakeCache(envelope(intentUntil(60_000)));

    const bootPort = fullOptions().deps(registry, publisher, tokens, cache).bootPort;

    expect(await bootPort?.expectedBoot('dev-1')).toEqual({ bootId: 'boot-1', intentPlanId: null, revoked: true });
    expect(cache.get).not.toHaveBeenCalled();
  });

  it('reads no plan when the device record is missing, has no bootIntent or the intent has expired', async () => {
    const tokens = fakeTokens();
    const expectations = [null, envelope(null), envelope(intentUntil(-60_000))];

    for (const raw of expectations) {
      const bootPort = fullOptions().deps(registry, publisher, tokens, fakeCache(raw)).bootPort;
      expect(await bootPort?.expectedBoot('dev-1')).toEqual({ bootId: 'boot-1', intentPlanId: null, revoked: false });
    }
  });

  it('rejects the boot lookup when the device record read fails', async () => {
    const cache = { get: vi.fn(async () => Promise.reject(new Error('redis down'))) };

    const bootPort = fullOptions().deps(registry, publisher, fakeTokens(), cache).bootPort;

    await expect(bootPort?.expectedBoot('dev-1')).rejects.toThrow('redis down');
  });

  it('refuses a token service without currentBoot', () => {
    expect(() => fullOptions().deps(registry, publisher, {}, fakeCache(null))).toThrow(
      'the token service does not expose currentBoot for the dispatcher',
    );
  });

  it('refuses a device record cache without get', () => {
    expect(() => fullOptions().deps(registry, publisher, fakeTokens(), {})).toThrow(
      'the device record cache does not expose get for the dispatcher',
    );
  });

  it('reads no plan and needs no cache when only the token service is injected', async () => {
    const options = buildDispatchModuleOptions({
      connectionRegistryToken: REGISTRY_TOKEN,
      resultPublisherToken: PUBLISHER_TOKEN,
      tokenServiceToken: TOKENS_TOKEN,
    });

    const bootPort = options.deps(registry, publisher, fakeTokens()).bootPort;

    expect(await bootPort?.expectedBoot('dev-1')).toEqual({ bootId: 'boot-1', intentPlanId: null, revoked: false });
  });
});
