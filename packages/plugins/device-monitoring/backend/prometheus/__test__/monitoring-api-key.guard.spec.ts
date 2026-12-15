import { createTestRequestContext } from '@hydrahost/plugin-sdk/testing';
import { HttpException, HttpStatus, Logger, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { createHash } from 'crypto';
import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DeviceMonitoringProxyController } from '../device-monitoring-proxy.controller';
import { CACHE_PREFIX, CACHE_TTL_SECONDS, MonitoringApiKeyGuard } from '../monitoring-api-key.guard';

const RAW_KEY = 'brokkr_live_test_key';
const CACHE_KEY = `${CACHE_PREFIX}:${createHash('sha256').update(RAW_KEY).digest('hex')}`;
const VERIFIED = { id: 'ak-1', referenceId: 'user-1', name: 'grafana' };
const ORG_ID = 'org-1';
const AUDIT_MESSAGE = `Monitoring proxy: request for organization=${ORG_ID}`;

function executionContext(headers: Record<string, string | string[] | undefined>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: vi.fn().mockReturnValue({ headers }),
      getResponse: vi.fn(),
      getNext: vi.fn(),
    }),
    switchToRpc: vi.fn(),
    switchToWs: vi.fn(),
    getClass: vi.fn(),
    getHandler: vi.fn(),
    getArgs: vi.fn(),
    getArgByIndex: vi.fn(),
    getType: vi.fn(),
  };
}

function makeGuard() {
  const authClient = {
    verifyApiKey: vi.fn(),
  };
  const redis = {
    get: vi.fn(),
    set: vi.fn(),
    setIfAbsent: vi.fn(),
    del: vi.fn(),
    extendIfValue: vi.fn().mockResolvedValue(false),
    deleteIfValue: vi.fn().mockResolvedValue(false),
    expire: vi.fn().mockResolvedValue(false),
  };
  const identityBinder = {
    bindVerifiedApiKey: vi.fn().mockResolvedValue(undefined),
  };
  const requestContext = createTestRequestContext({ organizationId: ORG_ID });
  const guard = new MonitoringApiKeyGuard(authClient, redis, identityBinder, requestContext);
  return { guard, authClient, redis, identityBinder, requestContext };
}

describe('MonitoringApiKeyGuard identity cache TTL', () => {
  let ttlLogSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    ttlLogSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    ttlLogSpy.mockRestore();
  });

  it('keeps a revoked key, a removed member or a banned user from outliving a minute of proxy access', () => {
    expect(CACHE_TTL_SECONDS).toBeLessThanOrEqual(60);
  });

  it('collapses a Grafana fan-out on a cold cache into one Better Auth verify', async () => {
    const { guard, authClient, redis, identityBinder } = makeGuard();
    redis.get.mockResolvedValue(null);
    let release: (value: { valid: true; key: typeof VERIFIED }) => void = () => undefined;
    authClient.verifyApiKey.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    const requests = Array.from({ length: 8 }, () =>
      guard.canActivate(executionContext({ 'x-api-key': RAW_KEY })),
    );
    release({ valid: true, key: VERIFIED });
    await Promise.all(requests);

    expect(authClient.verifyApiKey).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledTimes(1);
    expect(identityBinder.bindVerifiedApiKey).toHaveBeenCalledTimes(8);
  });

  it('rejects every waiter of a failing fan-out with the one auth error, without caching it', async () => {
    const { guard, authClient, redis } = makeGuard();
    redis.get.mockResolvedValue(null);
    let release: (value: { valid: false; error: { code: string; message: string } }) => void = () => undefined;
    authClient.verifyApiKey.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    const requests = Array.from({ length: 8 }, () =>
      guard.canActivate(executionContext({ 'x-api-key': RAW_KEY })),
    );
    release({ valid: false, error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
    const settled = await Promise.allSettled(requests);

    expect(authClient.verifyApiKey).toHaveBeenCalledTimes(1);
    expect(redis.set).not.toHaveBeenCalled();
    for (const result of settled) {
      expect(result.status).toBe('rejected');
      const reason = result.status === 'rejected' ? result.reason : null;
      expect(reason).toBeInstanceOf(HttpException);
      expect(reason instanceof HttpException ? reason.getStatus() : null).toBe(HttpStatus.TOO_MANY_REQUESTS);
    }
  });

  it('drops the in-flight entry when a verify fails so the next request retries instead of replaying it', async () => {
    const { guard, authClient } = makeGuard();
    authClient.verifyApiKey.mockResolvedValue({ valid: false, error: { code: 'INVALID', message: 'invalid' } });

    await expect(guard.canActivate(executionContext({ 'x-api-key': RAW_KEY }))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(guard.canActivate(executionContext({ 'x-api-key': RAW_KEY }))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );

    expect(authClient.verifyApiKey).toHaveBeenCalledTimes(2);
  });
});

describe('MonitoringApiKeyGuard', () => {
  let guard: MonitoringApiKeyGuard;
  let authClient: ReturnType<typeof makeGuard>['authClient'];
  let redis: ReturnType<typeof makeGuard>['redis'];
  let identityBinder: ReturnType<typeof makeGuard>['identityBinder'];
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    ({ guard, authClient, redis, identityBinder } = makeGuard());
    logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  it('skips Better Auth verify on a cache hit and binds the cached identity', async () => {
    redis.get.mockResolvedValue(JSON.stringify(VERIFIED));

    await expect(guard.canActivate(executionContext({ 'x-api-key': RAW_KEY }))).resolves.toBe(true);

    expect(authClient.verifyApiKey).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
    expect(identityBinder.bindVerifiedApiKey).toHaveBeenCalledWith(VERIFIED);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(AUDIT_MESSAGE);
  });

  it('skips Better Auth verify on a cache hit and binds the cached identity', async () => {
    redis.get.mockResolvedValue(JSON.stringify(VERIFIED));

    await expect(guard.canActivate(executionContext({ 'x-api-key': RAW_KEY }))).resolves.toBe(true);

    expect(authClient.verifyApiKey).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
    expect(identityBinder.bindVerifiedApiKey).toHaveBeenCalledWith(VERIFIED);
  });

  it('rejects a missing API key', async () => {
    await expect(guard.canActivate(executionContext({}))).rejects.toBeInstanceOf(UnauthorizedException);
    expect(authClient.verifyApiKey).not.toHaveBeenCalled();
    expect(redis.get).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalledWith(AUDIT_MESSAGE);
  });

  it('rejects an invalid API key', async () => {
    redis.get.mockResolvedValue(null);
    authClient.verifyApiKey.mockResolvedValue({
      valid: false,
      error: { code: 'INVALID_API_KEY', message: 'invalid' },
    });

    await expect(guard.canActivate(executionContext({ 'x-api-key': RAW_KEY }))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(redis.set).not.toHaveBeenCalled();
    expect(identityBinder.bindVerifiedApiKey).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalledWith(AUDIT_MESSAGE);
  });

  it('verifies then caches on a cache miss', async () => {
    redis.get.mockResolvedValue(null);
    authClient.verifyApiKey.mockResolvedValue({ valid: true, key: VERIFIED });

    await expect(guard.canActivate(executionContext({ 'x-api-key': RAW_KEY }))).resolves.toBe(true);

    expect(authClient.verifyApiKey).toHaveBeenCalledWith(RAW_KEY);
    expect(redis.set).toHaveBeenCalledWith(CACHE_KEY, JSON.stringify(VERIFIED), CACHE_TTL_SECONDS);
    expect(identityBinder.bindVerifiedApiKey).toHaveBeenCalledWith(VERIFIED);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(AUDIT_MESSAGE);
  });

  it('rejects when verifyApiKey returns valid:false without an error', async () => {
    redis.get.mockResolvedValue(null);
    authClient.verifyApiKey.mockResolvedValue({ valid: false });

    await expect(guard.canActivate(executionContext({ 'x-api-key': RAW_KEY }))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(redis.set).not.toHaveBeenCalled();
    expect(identityBinder.bindVerifiedApiKey).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalledWith(AUDIT_MESSAGE);
  });

  it('returns 429 when Better Auth rate-limits verification', async () => {
    redis.get.mockResolvedValue(null);
    authClient.verifyApiKey.mockResolvedValue({
      valid: false,
      error: { code: 'RATE_LIMITED', message: 'Too many requests' },
    });

    const thrown = guard.canActivate(executionContext({ 'x-api-key': RAW_KEY }));
    await expect(thrown).rejects.toBeInstanceOf(HttpException);
    await expect(thrown).rejects.toMatchObject({ status: 429 });
    expect(logSpy).not.toHaveBeenCalledWith(AUDIT_MESSAGE);
  });

  it('marks the prometheus catch-all as public so UnifiedIdentityGuard is skipped', () => {
    expect(Reflect.getMetadata('isPublic', DeviceMonitoringProxyController.prototype.proxyPrometheusQuery)).toBe(true);
  });
});
