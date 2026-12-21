import { readFileSync } from 'node:fs';

import { describe, expect, it, vi, type Mock } from 'vitest';

import { NO_BOOT_BINDING, type AuthSubject, type BootstrapSubject } from '../../auth-subject';

import { AgentServicer } from '../agent.servicer';
import {
  DeviceAuthInterceptor,
  GrpcStatusCode,
  type AuthContextBinder,
  type AuthInterceptorLogger,
  type InterceptableCall,
  type TokenVerifierPort,
} from '../auth.interceptor';
import { AGENT_SERVICE_RPC_TO_HANDLER, DEFAULT_AGENT_PROTO_PATH } from '../grpc-transport.factory';

const EXPECTED_METHODS: ReadonlySet<string> = new Set([
  'OpenSession',
  'ReportResult',
  'ReportProgress',
  'ReportPartialResult',
  'ReportLogs',
  'ReportTraces',
  'FetchBundle',
  'RenewToken',
  'PhoneHome',
  'ConsoleStream',
]);

const AGENT_SERVICE = 'brokkr.agent.v1.AgentService';

function methodPath(rpc: string): string {
  return `/${AGENT_SERVICE}/${rpc}`;
}

function buildInterceptor(verify: TokenVerifierPort['verify'] = vi.fn().mockResolvedValue(null)): {
  interceptor: DeviceAuthInterceptor;
  tokenService: TokenVerifierPort;
  binder: AuthContextBinder;
  logger: AuthInterceptorLogger;
} {
  const tokenService: TokenVerifierPort = { verify };
  const binder: AuthContextBinder = {
    bind: vi.fn().mockImplementation(async <T>(_s, fn: () => Promise<T>) => fn()),
  };
  const logger: AuthInterceptorLogger = {
    warning: vi.fn().mockResolvedValue(undefined),
  };
  const interceptor = new DeviceAuthInterceptor(tokenService, binder, logger);
  return { interceptor, tokenService, binder, logger };
}

function buildCall(
  method: string,
  metadata: ReadonlyArray<readonly [string, unknown]> = [],
): {
  call: InterceptableCall;
  abort: Mock<(...args: any[]) => any>;
} {
  const abort = vi.fn().mockImplementation((code: GrpcStatusCode, message: string) => {
    return Promise.reject(Object.assign(new Error(message), { code }));
  });
  const call: InterceptableCall = {
    method,
    metadata,
    abort: abort as unknown as InterceptableCall['abort'],
  };
  return { call, abort };
}

// Every rpc declared on AgentService in agent.proto with its stream modifiers.
function rpcsDeclaredInProto(): Map<string, { requestStream: boolean; responseStream: boolean }> {
  const text = readFileSync(DEFAULT_AGENT_PROTO_PATH, 'utf-8');
  const open = text.indexOf('service AgentService {');
  if (open === -1) throw new Error('service AgentService not found in agent.proto');
  const close = text.indexOf('\n}', open);
  const body = text.slice(open, close);
  const result = new Map<string, { requestStream: boolean; responseStream: boolean }>();
  for (const m of body.matchAll(
    /^\s*rpc\s+([A-Za-z0-9_]+)\s*\((?:(stream)\s+)?[A-Za-z0-9_.]+\)\s*returns\s*\((?:(stream)\s+)?[A-Za-z0-9_.]+\)/gm,
  )) {
    result.set(m[1]!, { requestStream: m[2] === 'stream', responseStream: m[3] === 'stream' });
  }
  return result;
}

describe('grpc interceptor coverage', () => {
  it('expected method list matches AgentServicer prototype', () => {
    const proto = AgentServicer.prototype;
    const servicerMethods = new Set(
      Object.getOwnPropertyNames(proto).filter((name) => {
        if (name === 'constructor') return false;
        if (name.startsWith('_')) return false;
        if (name === 'resolveZctrlId') return false;
        const value = (proto as unknown as Record<string, unknown>)[name];
        return typeof value === 'function';
      }),
    );
    expect(servicerMethods).toEqual(EXPECTED_METHODS);
  });

  it('every RPC in the transport table is in the expected set, and vice versa', () => {
    const tableRpcs = new Set(AGENT_SERVICE_RPC_TO_HANDLER.map((r) => r.rpc));
    expect(tableRpcs).toEqual(EXPECTED_METHODS);
  });

  it('every rpc declared in agent.proto is served through the interceptor-wrapped table', () => {
    const declared = rpcsDeclaredInProto();
    expect(declared.size).toBeGreaterThan(0);
    const tableRpcs = new Set(AGENT_SERVICE_RPC_TO_HANDLER.map((r) => r.rpc));
    expect(tableRpcs).toEqual(new Set(declared.keys()));
  });

  it('table kind matches stream modifiers declared in agent.proto', () => {
    const declared = rpcsDeclaredInProto();
    for (const route of AGENT_SERVICE_RPC_TO_HANDLER) {
      const proto = declared.get(route.rpc);
      expect(proto, `${route.rpc} not found in proto`).toBeDefined();
      const expectedType =
        proto!.requestStream && proto!.responseStream ? 'bidi' : proto!.responseStream ? 'serverStream' : 'unary';
      expect(route.type, `${route.rpc} kind mismatch`).toBe(expectedType);
    }
  });

  it('the table knows exactly the three RPC kinds the wrapper auth-gates', () => {
    const kinds = new Set(AGENT_SERVICE_RPC_TO_HANDLER.map((r) => r.type));
    expect([...kinds].sort()).toEqual(['bidi', 'serverStream', 'unary']);
  });

  it.each([...EXPECTED_METHODS].sort())('%s rejects without bearer token', async (methodName) => {
    const { interceptor, binder, logger } = buildInterceptor();
    const { call, abort } = buildCall(methodPath(methodName));
    const next = vi.fn().mockResolvedValue(undefined);

    await expect(interceptor.intercept(call, next)).rejects.toMatchObject({
      message: 'invalid or missing agent token',
      code: GrpcStatusCode.UNAUTHENTICATED,
    });

    expect(abort).toHaveBeenCalledWith(GrpcStatusCode.UNAUTHENTICATED, 'invalid or missing agent token');
    expect(next).not.toHaveBeenCalled();
    expect(binder.bind).not.toHaveBeenCalled();
    expect(logger.warning).toHaveBeenCalledWith(`auth rejected method=${methodPath(methodName)} reason=missing`);
  });

  it.each([...EXPECTED_METHODS].sort())(
    '%s binds a bootstrap subject for servicer-side authorization',
    async (methodName) => {
      const subject: BootstrapSubject = {
        kind: 'bootstrap',
        grants: 'device',
        subjectId: '1610',
        tokenHash: 'h'.repeat(64),
        issuedAt: 1,
        expiresAt: 2,
        ...NO_BOOT_BINDING,
      };
      const verify = vi.fn(async () => subject);
      const bound: AuthSubject[] = [];
      const binder: AuthContextBinder = {
        bind: async <T>(s: AuthSubject, fn: () => Promise<T>): Promise<T> => {
          bound.push(s);
          return fn();
        },
      };
      const interceptor = new DeviceAuthInterceptor({ verify }, binder, { warning: vi.fn() });
      const { call, abort } = buildCall(methodPath(methodName));
      const withBearer: InterceptableCall = { ...call, metadata: [['authorization', 'Bearer BOOT']] };
      const next = vi.fn().mockResolvedValue('ok');

      await expect(interceptor.intercept(withBearer, next)).resolves.toBe('ok');

      expect(verify).toHaveBeenCalledWith('BOOT');
      expect(bound).toEqual([subject]);
      expect(abort).not.toHaveBeenCalled();
    },
  );

  it.each([...EXPECTED_METHODS].sort())('%s rejects an invalid bearer token', async (methodName) => {
    const verify = vi.fn().mockResolvedValue(null);
    const { interceptor, binder, logger } = buildInterceptor(verify);
    const { call, abort } = buildCall(methodPath(methodName), [['authorization', 'Bearer not-a-real-token']]);
    const next = vi.fn().mockResolvedValue(undefined);

    await expect(interceptor.intercept(call, next)).rejects.toMatchObject({
      code: GrpcStatusCode.UNAUTHENTICATED,
    });

    expect(verify).toHaveBeenCalledWith('not-a-real-token');
    expect(abort).toHaveBeenCalledWith(GrpcStatusCode.UNAUTHENTICATED, 'invalid or missing agent token');
    expect(next).not.toHaveBeenCalled();
    expect(binder.bind).not.toHaveBeenCalled();
    expect(logger.warning).toHaveBeenCalledWith(`auth rejected method=${methodPath(methodName)} reason=invalid`);
  });

  it('ConsoleStream admits a verified bearer and binds the subject around the handler', async () => {
    const subject = { kind: 'bridge', bridgeId: 'bridge-1', issuedAt: 1 } as const;
    const verify = vi.fn().mockResolvedValue(subject);
    const { interceptor, binder } = buildInterceptor(verify);
    const { call, abort } = buildCall(methodPath('ConsoleStream'), [['authorization', 'Bearer good']]);
    const next = vi.fn().mockResolvedValue('handled');

    await expect(interceptor.intercept(call, next)).resolves.toBe('handled');
    expect(abort).not.toHaveBeenCalled();
    expect(binder.bind).toHaveBeenCalledWith(subject, next);
  });
});
