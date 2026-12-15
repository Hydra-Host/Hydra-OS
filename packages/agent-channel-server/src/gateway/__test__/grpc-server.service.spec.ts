import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetAgentChannelLoggerForTests, setAgentChannelLogger } from '../../logging';
import { AgentServicer } from '../agent.servicer';
import type { AgentServicerDeps } from '../agent.servicer.types';
import {
  DeviceAuthInterceptor,
  type AuthContextBinder,
  type AuthInterceptorLogger,
  type TokenVerifierPort,
} from '../auth.interceptor';
import {
  buildInterceptors,
  DEFAULT_GRPC_SERVER_OPTIONS,
  getGrpcServerStatus,
  GrpcServerService,
  resetGrpcServerStatusForTests,
  type AgentServicerFactory,
  type AuthInterceptorFactory,
  type GrpcTransportBindArgs,
  type GrpcTransportFactory,
  type GrpcTransportServer,
} from '../grpc-server.service';
import { resetGrpcConfigForTests } from '../grpc.config';

function buildAuthInterceptor(): DeviceAuthInterceptor {
  const tokenService: TokenVerifierPort = { verify: vi.fn().mockResolvedValue(null) };
  const binder: AuthContextBinder = {
    bind: vi.fn().mockImplementation(async <T>(_s, fn: () => Promise<T>) => fn()),
  };
  const logger: AuthInterceptorLogger = { warning: vi.fn().mockResolvedValue(undefined) };
  return new DeviceAuthInterceptor(tokenService, binder, logger);
}

function buildAgentServicer(): AgentServicer {
  return new AgentServicer({} as unknown as AgentServicerDeps);
}

interface Captured {
  args: GrpcTransportBindArgs | null;
  closeCalls: { graceSeconds: number }[];
  transport: GrpcTransportServer;
}

function buildTransportFactory(): { factory: GrpcTransportFactory; captured: Captured } {
  const captured: Captured = {
    args: null,
    closeCalls: [],
    transport: { close: vi.fn() } as unknown as GrpcTransportServer,
  };
  const transport: GrpcTransportServer = {
    close: vi.fn().mockImplementation(async (opts: { graceSeconds: number }) => {
      captured.closeCalls.push(opts);
    }),
  };
  captured.transport = transport;
  const factory: GrpcTransportFactory = {
    startServer: vi.fn().mockImplementation(async (args: GrpcTransportBindArgs) => {
      captured.args = args;
      return transport;
    }),
  };
  return { factory, captured };
}

describe('buildInterceptors', () => {
  it('returns a list whose entries include DeviceAuthInterceptor', () => {
    const built = buildInterceptors({
      build: () => buildAuthInterceptor(),
    });
    expect(built.some((i) => i instanceof DeviceAuthInterceptor)).toBe(true);
  });

  it('returns an Array', () => {
    const built = buildInterceptors({ build: () => buildAuthInterceptor() });
    expect(Array.isArray(built)).toBe(true);
  });

  it('DeviceAuthInterceptor entry is a real instance, not a class reference', () => {
    const built = buildInterceptors({ build: () => buildAuthInterceptor() });
    expect(built[0]).toBeInstanceOf(DeviceAuthInterceptor);
  });

  it('puts the auth interceptor FIRST in the chain', () => {
    const built = buildInterceptors({ build: () => buildAuthInterceptor() });
    expect(built[0]).toBeInstanceOf(DeviceAuthInterceptor);
  });

  it('invokes the factory on every call', () => {
    const factory: AuthInterceptorFactory = { build: vi.fn(() => buildAuthInterceptor()) };
    buildInterceptors(factory);
    buildInterceptors(factory);
    expect(factory.build).toHaveBeenCalledTimes(2);
  });
});

describe('GrpcServerService.startServer', () => {
  const authInterceptorFactory: AuthInterceptorFactory = {
    build: () => buildAuthInterceptor(),
  };
  const servicerFactory: AgentServicerFactory = {
    build: () => buildAgentServicer(),
  };

  it('binds the transport on the requested host:port with default options', async () => {
    const { factory, captured } = buildTransportFactory();
    const service = new GrpcServerService({
      authInterceptorFactory,
      servicerFactory,
      transportFactory: factory,
    });

    await service.startServer({ internalPort: 50051, internalHost: '127.0.0.1' });

    expect(factory.startServer).toHaveBeenCalledTimes(1);
    expect(captured.args).not.toBeNull();
    expect(captured.args?.bindHost).toBe('127.0.0.1');
    expect(captured.args?.port).toBe(50051);
    expect(captured.args?.options).toEqual(DEFAULT_GRPC_SERVER_OPTIONS);
  });

  it('defaults bindHost to 127.0.0.1 when not provided', async () => {
    const { factory, captured } = buildTransportFactory();
    const service = new GrpcServerService({
      authInterceptorFactory,
      servicerFactory,
      transportFactory: factory,
    });

    await service.startServer({ internalPort: 9082 });

    expect(captured.args?.bindHost).toBe('127.0.0.1');
  });

  it('passes the built interceptors (auth first) and a fresh servicer to the transport', async () => {
    const { factory, captured } = buildTransportFactory();
    const buildAuthSpy = vi.fn(() => buildAuthInterceptor());
    const buildServicerSpy = vi.fn(() => buildAgentServicer());
    const service = new GrpcServerService({
      authInterceptorFactory: { build: buildAuthSpy },
      servicerFactory: { build: buildServicerSpy },
      transportFactory: factory,
    });

    await service.startServer({ internalPort: 50051 });

    expect(buildAuthSpy).toHaveBeenCalledTimes(1);
    expect(buildServicerSpy).toHaveBeenCalledTimes(1);
    expect(captured.args?.interceptors).toHaveLength(1);
    expect(captured.args?.interceptors[0]).toBeInstanceOf(DeviceAuthInterceptor);
    expect(captured.args?.servicer).toBeInstanceOf(AgentServicer);
  });

  it('honours an override option block', async () => {
    const { factory, captured } = buildTransportFactory();
    const customOptions = {
      ...DEFAULT_GRPC_SERVER_OPTIONS,
      keepaliveTimeMs: 1234,
      maxReceiveMessageBytes: 4096,
    };
    const service = new GrpcServerService({
      authInterceptorFactory,
      servicerFactory,
      transportFactory: factory,
      options: customOptions,
    });

    await service.startServer({ internalPort: 50051 });

    expect(captured.args?.options).toEqual(customOptions);
  });

  it('returns the transport directly so close() reaches it with graceSeconds', async () => {
    const { factory, captured } = buildTransportFactory();
    const service = new GrpcServerService({
      authInterceptorFactory,
      servicerFactory,
      transportFactory: factory,
    });

    const handle = await service.startServer({ internalPort: 50051 });
    await handle.close({ graceSeconds: 5 });

    expect(captured.transport.close).toHaveBeenCalledWith({ graceSeconds: 5 });
    expect(captured.closeCalls).toEqual([{ graceSeconds: 5 }]);
  });

  it('default options match the expected server options block', () => {
    expect(DEFAULT_GRPC_SERVER_OPTIONS).toEqual({
      keepaliveTimeMs: 30_000,
      keepaliveTimeoutMs: 10_000,
      http2MinPingIntervalWithoutDataMs: 10_000,
      http2MaxPingsWithoutData: 0,
      maxReceiveMessageBytes: 16 * 1024 * 1024,
      soReuseport: 0,
    });
  });
});

describe('GrpcServerService.onModuleInit', () => {
  const authInterceptorFactory: AuthInterceptorFactory = { build: () => buildAuthInterceptor() };
  const servicerFactory: AgentServicerFactory = { build: () => buildAgentServicer() };

  afterEach(() => {
    resetGrpcConfigForTests();
    resetAgentChannelLoggerForTests();
    resetGrpcServerStatusForTests();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function silenceLogger(): { info: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> } {
    const info = vi.fn();
    const error = vi.fn();
    setAgentChannelLogger({ debug: vi.fn(), info, warning: vi.fn(), error });
    return { info, error };
  }

  it('logs FATAL and rethrows the bind error so the consuming app decides to exit', async () => {
    const bindError = new Error('failed to bind gRPC AgentService listener (port already in use?)');
    const failingFactory: GrpcTransportFactory = {
      startServer: vi.fn().mockRejectedValue(bindError),
    };
    const { error: logErrorSpy } = silenceLogger();
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const service = new GrpcServerService({
      authInterceptorFactory,
      servicerFactory,
      transportFactory: failingFactory,
    });

    await expect(service.onModuleInit()).rejects.toBe(bindError);

    expect(failingFactory.startServer).toHaveBeenCalledTimes(1);
    expect(logErrorSpy).toHaveBeenCalledWith(expect.stringMatching(/FATAL/), expect.anything());
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('records bound:false status on bind failure', async () => {
    const failingFactory: GrpcTransportFactory = {
      startServer: vi.fn().mockRejectedValue(new Error('bind failed')),
    };
    silenceLogger();
    vi.stubEnv('GRPC_INTERNAL_HOST', '10.1.2.3');
    vi.stubEnv('GRPC_INTERNAL_PORT', '19082');
    const service = new GrpcServerService({
      authInterceptorFactory,
      servicerFactory,
      transportFactory: failingFactory,
    });

    await expect(service.onModuleInit()).rejects.toThrow('bind failed');

    expect(getGrpcServerStatus()).toEqual({ bound: false, internalHost: '10.1.2.3', internalPort: 19082 });
  });

  it('success path: binds on the configured host:port and records bound:true status', async () => {
    const { factory, captured } = buildTransportFactory();
    silenceLogger();
    vi.stubEnv('GRPC_ENABLED', 'true');
    vi.stubEnv('GRPC_INTERNAL_HOST', '10.9.8.7');
    vi.stubEnv('GRPC_INTERNAL_PORT', '15051');
    const service = new GrpcServerService({
      authInterceptorFactory,
      servicerFactory,
      transportFactory: factory,
    });

    await service.onModuleInit();

    expect(factory.startServer).toHaveBeenCalledTimes(1);
    expect(captured.args?.bindHost).toBe('10.9.8.7');
    expect(captured.args?.port).toBe(15051);
    expect(getGrpcServerStatus()).toEqual({ bound: true, internalHost: '10.9.8.7', internalPort: 15051 });
  });

  it('disabled path: GRPC_ENABLED=false skips the transport entirely and records bound:false', async () => {
    const { factory } = buildTransportFactory();
    const { info: logInfoSpy } = silenceLogger();
    vi.stubEnv('GRPC_ENABLED', 'false');
    vi.stubEnv('GRPC_INTERNAL_HOST', '127.0.0.1');
    vi.stubEnv('GRPC_INTERNAL_PORT', '9082');
    const service = new GrpcServerService({
      authInterceptorFactory,
      servicerFactory,
      transportFactory: factory,
    });

    await service.onModuleInit();

    expect(factory.startServer).not.toHaveBeenCalled();
    expect(logInfoSpy).toHaveBeenCalledWith(
      expect.stringMatching(/disabled via GRPC_ENABLED=false/),
      expect.anything(),
    );
    expect(getGrpcServerStatus()).toEqual({ bound: false, internalHost: '127.0.0.1', internalPort: 9082 });
  });
});

describe('GrpcServerService.onApplicationShutdown', () => {
  const authInterceptorFactory: AuthInterceptorFactory = { build: () => buildAuthInterceptor() };
  const servicerFactory: AgentServicerFactory = { build: () => buildAgentServicer() };

  afterEach(() => {
    resetGrpcConfigForTests();
    resetAgentChannelLoggerForTests();
    resetGrpcServerStatusForTests();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function buildStartedService(): Promise<{ service: GrpcServerService; captured: Captured }> {
    const { factory, captured } = buildTransportFactory();
    setAgentChannelLogger({ debug: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn() });
    vi.stubEnv('GRPC_ENABLED', 'true');
    const service = new GrpcServerService({
      authInterceptorFactory,
      servicerFactory,
      transportFactory: factory,
    });
    return service.onModuleInit().then(() => ({ service, captured }));
  }

  it('closes the transport with the 5-second grace period and clears the status', async () => {
    const { service, captured } = await buildStartedService();
    expect(getGrpcServerStatus()?.bound).toBe(true);

    await service.onApplicationShutdown();

    expect(captured.closeCalls).toEqual([{ graceSeconds: 5 }]);
    expect(getGrpcServerStatus()).toBeNull();
  });

  it('nulls the handle: a second shutdown is a no-op and does not close twice', async () => {
    const { service, captured } = await buildStartedService();

    await service.onApplicationShutdown();
    await service.onApplicationShutdown();

    expect(captured.closeCalls).toEqual([{ graceSeconds: 5 }]);
  });

  it('is a no-op when the server never started (handle is null)', async () => {
    const { factory } = buildTransportFactory();
    setAgentChannelLogger({ debug: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn() });
    const service = new GrpcServerService({
      authInterceptorFactory,
      servicerFactory,
      transportFactory: factory,
    });

    await service.onApplicationShutdown();

    expect(factory.startServer).not.toHaveBeenCalled();
    expect(getGrpcServerStatus()).toBeNull();
  });

  it('clears the status even when the transport close throws', async () => {
    const { service, captured } = await buildStartedService();
    (captured.transport.close as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('close blew up'));

    await expect(service.onApplicationShutdown()).rejects.toThrow('close blew up');

    expect(getGrpcServerStatus()).toBeNull();
  });
});
