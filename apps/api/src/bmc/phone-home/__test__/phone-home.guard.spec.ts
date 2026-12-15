import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { DeviceTokenContext } from '@repo/database';
import { ContextService } from 'src/common/context/context.service';
import { ThrottlerException } from 'src/common/errors/throttler.exception';
import { REDIS_CLIENT } from 'src/common/redis';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { PhoneHomeGuard, type PhoneHomeRequest } from '../phone-home.guard';

const CLIENT_IP = '203.0.113.7';
const KEY = `phone-home:auth-fail:${CLIENT_IP}`;

const identity = {
  deviceId: 'device-uuid',
  tokenId: 'token-uuid',
  context: DeviceTokenContext.DEPLOYMENT_OS,
  supplierId: 'supplier-uuid',
  zoneId: 'zone-uuid',
  systemUuid: null,
  deploymentId: 'deployment-uuid',
};

function createExecutionContext(request: Partial<PhoneHomeRequest>): ExecutionContext {
  return {
    getClass: vi.fn(),
    getHandler: vi.fn(),
    getArgs: vi.fn().mockReturnValue([request]),
    getArgByIndex: vi.fn().mockImplementation((index: number) => [request][index]),
    switchToRpc: vi.fn(),
    switchToHttp: vi.fn().mockReturnValue({
      getRequest: () => request,
      getResponse: vi.fn(),
      getNext: vi.fn(),
    }),
    switchToWs: vi.fn(),
    getType: vi.fn().mockReturnValue('http'),
  };
}

function phoneHomeRequest(overrides: Record<string, unknown> = {}): Partial<PhoneHomeRequest> {
  return {
    method: 'GET',
    path: '/api/v1/bmc/phone-home',
    route: { path: '/api/v1/bmc/phone-home' },
    headers: { authorization: 'Bearer test-os-token-123' },
    ip: CLIENT_IP,
    socket: { remoteAddress: CLIENT_IP },
    ...overrides,
  } as Partial<PhoneHomeRequest>;
}

describe('PhoneHomeGuard', () => {
  let guard: PhoneHomeGuard;
  let deviceTokensService: { verifyPlaintextToken: Mock };
  let contextService: { deviceIdentity?: unknown };
  let chain: { set: Mock; incr: Mock; exec: Mock };
  let redisGet: Mock;
  let multi: Mock;
  let forbiddenAccess: string[];
  let logger: { warn: Mock; log: Mock; error: Mock; debug: Mock };

  function failWithCount(count: number): void {
    deviceTokensService.verifyPlaintextToken.mockRejectedValue(new UnauthorizedException('Unknown device token'));
    chain.exec.mockResolvedValue([
      [null, 'OK'],
      [null, count],
    ]);
  }

  beforeEach(async () => {
    vi.stubEnv('TRUST_PROXY', undefined);
    vi.stubEnv('LOCAL_SIMULATION_ENABLED', undefined);
    vi.stubEnv('AUTH_BYPASS_ENABLED', undefined);
    deviceTokensService = { verifyPlaintextToken: vi.fn().mockResolvedValue(identity) };
    contextService = {};
    redisGet = vi.fn().mockResolvedValue(null);
    chain = { set: vi.fn(), incr: vi.fn(), exec: vi.fn() };
    chain.set.mockReturnValue(chain);
    chain.incr.mockReturnValue(chain);
    multi = vi.fn().mockReturnValue(chain);
    forbiddenAccess = [];
    const redis = new Proxy(
      { get: redisGet, multi },
      {
        get(target, prop, receiver) {
          if (prop === 'incr' || prop === 'expire') forbiddenAccess.push(prop);
          return Reflect.get(target, prop, receiver);
        },
      },
    );
    logger = { warn: vi.fn(), log: vi.fn(), error: vi.fn(), debug: vi.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PhoneHomeGuard,
        { provide: DeviceTokensService, useValue: deviceTokensService },
        { provide: ContextService, useValue: contextService },
        { provide: REDIS_CLIENT, useValue: redis },
        { provide: 'LoggerServicePhoneHomeGuard', useValue: logger },
      ],
    }).compile();

    guard = module.get(PhoneHomeGuard);
  });

  afterEach(() => {
    expect(forbiddenAccess).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('sets phoneHome.deviceId from a valid bearer token and passes the route template', async () => {
    const request = phoneHomeRequest();

    await expect(guard.canActivate(createExecutionContext(request))).resolves.toBe(true);
    expect(deviceTokensService.verifyPlaintextToken).toHaveBeenCalledWith(
      expect.objectContaining({ plaintext: 'test-os-token-123', route: 'GET /api/v1/bmc/phone-home' }),
    );
    expect(contextService.deviceIdentity).toEqual(expect.objectContaining({ deviceId: 'device-uuid' }));
    expect(request.phoneHome).toEqual({ deviceId: 'device-uuid' });
    expect(multi).not.toHaveBeenCalled();
  });

  it('rejects an invalid authorization header', async () => {
    failWithCount(1);
    const request = phoneHomeRequest({ headers: { authorization: 'Basic dXNlcjpwYXNz' } });

    await expect(guard.canActivate(createExecutionContext(request))).rejects.toThrow(UnauthorizedException);
    expect(redisGet).toHaveBeenCalledWith(KEY);
    expect(multi).toHaveBeenCalledTimes(1);
    expect(chain.incr).toHaveBeenCalledWith(KEY);
  });

  it('records an unknown token atomically with its TTL and rethrows the 401', async () => {
    failWithCount(1);

    await expect(guard.canActivate(createExecutionContext(phoneHomeRequest()))).rejects.toThrow(UnauthorizedException);

    expect(redisGet).toHaveBeenCalledWith(KEY);
    expect(multi).toHaveBeenCalledTimes(1);
    expect(chain.set).toHaveBeenCalledWith(KEY, 0, 'EX', 60, 'NX');
    expect(chain.incr).toHaveBeenCalledWith(KEY);
    expect(chain.set.mock.invocationCallOrder[0]).toBeLessThan(chain.incr.mock.invocationCallOrder[0]);
    expect(chain.exec).toHaveBeenCalledTimes(1);
  });

  it('logs the throttle trip exactly when the count reaches 30', async () => {
    for (const count of [29, 30, 31]) {
      failWithCount(count);
      await expect(guard.canActivate(createExecutionContext(phoneHomeRequest()))).rejects.toThrow(
        UnauthorizedException,
      );
    }

    const tripLines = logger.warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('phone-home.auth_throttled'));
    expect(tripLines).toEqual([`phone-home.auth_throttled ip=${CLIENT_IP} failures=30 window=60s`]);
  });

  // A NAT'd zone phones home through one public IP: a junk or stale-token caller must never lock out a valid device.
  it('lets a valid token through even when its IP is over the failure budget', async () => {
    redisGet.mockResolvedValue('30');

    await expect(guard.canActivate(createExecutionContext(phoneHomeRequest()))).resolves.toBe(true);
    expect(multi).not.toHaveBeenCalled();
  });

  it('returns 429 for a failed auth over budget, skipping the failure audit and the write', async () => {
    redisGet.mockResolvedValue('30');
    failWithCount(31);

    await expect(guard.canActivate(createExecutionContext(phoneHomeRequest()))).rejects.toBeInstanceOf(
      ThrottlerException,
    );
    expect(deviceTokensService.verifyPlaintextToken).toHaveBeenCalledWith(
      expect.objectContaining({ skipFailureAudit: true }),
    );
    expect(multi).not.toHaveBeenCalled();
  });

  it('keeps auditing failures while the IP is under budget', async () => {
    redisGet.mockResolvedValue('29');
    failWithCount(30);

    await expect(guard.canActivate(createExecutionContext(phoneHomeRequest()))).rejects.toThrow(UnauthorizedException);
    expect(deviceTokensService.verifyPlaintextToken).toHaveBeenCalledWith(
      expect.objectContaining({ skipFailureAudit: false }),
    );
  });

  it('serves a valid device after 31 junk failures from the same IP while the junk gets 429', async () => {
    let failures = 0;
    redisGet.mockImplementation(async () => (failures ? String(failures) : null));
    chain.exec.mockImplementation(async () => [
      [null, 'OK'],
      [null, ++failures],
    ]);
    deviceTokensService.verifyPlaintextToken.mockImplementation(async ({ plaintext }: { plaintext: string }) => {
      if (plaintext === 'junk') throw new UnauthorizedException('Unknown device token');
      return identity;
    });
    const junk = () =>
      guard.canActivate(createExecutionContext(phoneHomeRequest({ headers: { authorization: 'Bearer junk' } })));

    for (let i = 0; i < 30; i++) await expect(junk()).rejects.toThrow(UnauthorizedException);
    await expect(junk()).rejects.toBeInstanceOf(ThrottlerException);

    const valid = phoneHomeRequest();
    await expect(guard.canActivate(createExecutionContext(valid))).resolves.toBe(true);
    expect(valid.phoneHome).toEqual({ deviceId: 'device-uuid' });
  });

  it('counts a missing authorization header as a failure', async () => {
    failWithCount(1);

    await expect(guard.canActivate(createExecutionContext(phoneHomeRequest({ headers: {} })))).rejects.toThrow(
      UnauthorizedException,
    );
    expect(multi).toHaveBeenCalledTimes(1);
  });

  it('fails open when the budget read errors', async () => {
    redisGet.mockRejectedValue(new Error('ERR'));

    await expect(guard.canActivate(createExecutionContext(phoneHomeRequest()))).resolves.toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('failing open'));
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('ERR'))],
    [
      'returns an error entry',
      () =>
        Promise.resolve([
          [new Error('ERR'), null],
          [null, null],
        ]),
    ],
  ])('rethrows the original 401 when the failure record %s', async (_label, exec) => {
    const original = new UnauthorizedException('Unknown device token');
    deviceTokensService.verifyPlaintextToken.mockRejectedValue(original);
    chain.exec.mockImplementation(exec);

    await expect(guard.canActivate(createExecutionContext(phoneHomeRequest()))).rejects.toBe(original);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('failing open'));
  });

  it('skips the budget entirely under the local-sim bypass', async () => {
    vi.stubEnv('LOCAL_SIMULATION_ENABLED', 'true');
    vi.stubEnv('HH_ENV', 'dev');
    vi.stubEnv('NODE_ENV', 'development');
    redisGet.mockResolvedValue('999');

    await expect(guard.canActivate(createExecutionContext(phoneHomeRequest()))).resolves.toBe(true);
    expect(redisGet).not.toHaveBeenCalled();
  });

  it('does not count errors other than failed auth', async () => {
    const error = new Error('db down');
    deviceTokensService.verifyPlaintextToken.mockRejectedValue(error);

    await expect(guard.canActivate(createExecutionContext(phoneHomeRequest()))).rejects.toBe(error);
    expect(multi).not.toHaveBeenCalled();
  });

  it('skips the budget when no client IP can be resolved', async () => {
    failWithCount(1);
    const request = phoneHomeRequest({ ip: undefined });

    await expect(guard.canActivate(createExecutionContext(request))).rejects.toThrow(UnauthorizedException);
    expect(redisGet).not.toHaveBeenCalled();
    expect(multi).not.toHaveBeenCalled();
  });

  it('keys the budget on the throttle client IP, not a forwarded entry', async () => {
    vi.stubEnv('TRUST_PROXY', 'loopback,uniquelocal');
    failWithCount(1);
    const request = phoneHomeRequest({
      ip: '192.0.2.1',
      socket: { remoteAddress: '10.0.0.5' },
      headers: { authorization: 'Bearer unknown', 'x-forwarded-for': '192.0.2.1, 10.20.0.9' },
    });

    await expect(guard.canActivate(createExecutionContext(request))).rejects.toThrow(UnauthorizedException);
    expect(redisGet).toHaveBeenCalledWith('phone-home:auth-fail:10.20.0.9');
  });
});
