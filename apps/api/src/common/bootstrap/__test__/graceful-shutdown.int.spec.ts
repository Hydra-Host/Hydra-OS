import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { getQueueToken } from '@nestjs/bullmq';
import {
  Controller,
  Get,
  Global,
  Injectable,
  Module,
  ShutdownSignal,
  Sse,
  type INestApplication,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { Pool } from 'pg';
import { NEVER, type Observable } from 'rxjs';
import { DesignationOperatorPolicy, OPERATOR_POLICY } from 'src/common/authz/operator-policy';
import { DEVICE_STATUS_EFFECTS_QUEUE } from 'src/devices/device-status-effects/device-status-effects.types';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaModule } from 'src/prisma';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableGracefulShutdown } from '../graceful-shutdown';

const skip = !process.env.DATABASE_URL;

const REQUEST_SQL = "SELECT 'in-flight request' AS probe";
const JOB_SQL = "SELECT 'running job' AS probe";
// Long enough for every shutdown phase that does not wait on the held statement to run.
const OTHER_PHASES_MS = 200;

interface HeldStatement {
  reached: Promise<void>;
  release: () => void;
  wait: () => Promise<void>;
}

// A statement the pg pool has been handed but not yet sent to the server: the state the request in
// BROKKR-API-KN was in when the pool ended under it.
const held = new Map<string, HeldStatement>();

function holdStatement(sql: string): HeldStatement {
  let reach: () => void = () => undefined;
  let release: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const statement = {
    reached,
    release,
    wait: () => {
      reach();
      return released;
    },
  };
  held.set(sql, statement);
  return statement;
}

const requestQueried = vi.fn();
const jobQueried = vi.fn();
const httpClosed = vi.fn();
let releaseParked: () => void = () => undefined;
let parkedEntered: Promise<void> = Promise.resolve();
let enterParked: () => void = () => undefined;

@Controller('probe')
class ProbeController {
  constructor(private readonly prisma: PrismaClient) {}

  @Get('querying')
  async querying(): Promise<{ ok: boolean }> {
    await this.prisma.$queryRawUnsafe(REQUEST_SQL);
    requestQueried();
    return { ok: true };
  }

  @Get('parked')
  async parked(): Promise<{ ok: boolean }> {
    enterParked();
    await new Promise<void>((resolve) => (releaseParked = resolve));
    requestQueried();
    return { ok: true };
  }

  @Sse('stream')
  stream(): Observable<MessageEvent> {
    return NEVER;
  }
}

// Stands in for a BullMQ worker: @nestjs/bullmq closes workers in onApplicationShutdown, waiting for their running jobs.
@Injectable()
class WorkerWithRunningJob implements OnApplicationShutdown {
  failure: unknown;
  private job: Promise<void> = Promise.resolve();

  constructor(private readonly prisma: PrismaClient) {}

  start(): void {
    this.job = this.prisma.$queryRawUnsafe(JOB_SQL).then(
      () => jobQueried(),
      (error: unknown) => {
        this.failure = error;
      },
    );
  }

  async onApplicationShutdown(): Promise<void> {
    await this.job;
  }
}

@Global()
@Module({
  providers: [
    { provide: RedisPubSubService, useValue: {} },
    { provide: LoggerService, useValue: { setContext: () => undefined } },
    { provide: PLUGIN_EVENT_BUS, useValue: { emit: () => undefined } },
    { provide: OPERATOR_POLICY, useClass: DesignationOperatorPolicy },
  ],
  exports: [RedisPubSubService, LoggerService, PLUGIN_EVENT_BUS, OPERATOR_POLICY],
})
class StubInfraModule {}

let app: INestApplication | undefined;
let shutdownFinished = false;
let agent: http.Agent | undefined;
const listenersBefore = new Map<ShutdownSignal, Set<NodeJS.SignalsListener>>();

beforeEach(() => {
  for (const signal of Object.values(ShutdownSignal)) listenersBefore.set(signal, new Set(process.listeners(signal)));
  // Boss has no RollbackSafePrismaPg, so the statement is held at the pg Pool layer, one level below the adapter.
  const poolQuery = Pool.prototype.query;
  vi.spyOn(Pool.prototype, 'query').mockImplementation(async function (this: Pool, ...args: unknown[]) {
    const config = args[0] as { text?: string } | undefined;
    if (typeof config?.text === 'string') await held.get(config.text)?.wait();
    return (poolQuery as (...queryArgs: unknown[]) => unknown).apply(this, args);
  });
});

afterEach(async () => {
  for (const statement of held.values()) statement.release();
  held.clear();
  releaseParked();
  agent?.destroy();
  agent = undefined;
  // A test that failed before its shutdown finished leaves the app and its signal listeners behind.
  for (const signal of Object.values(ShutdownSignal)) {
    const before = listenersBefore.get(signal);
    for (const listener of process.listeners(signal)) {
      if (!before?.has(listener)) process.removeListener(signal, listener);
    }
  }
  if (app && !shutdownFinished) await app.close();
  app = undefined;
  shutdownFinished = false;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function startApp(drainTimeoutMs: number): Promise<{ port: number; shutDown: () => Promise<unknown> }> {
  parkedEntered = new Promise((resolve) => (enterParked = resolve));

  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), StubInfraModule, PrismaModule],
    controllers: [ProbeController],
    providers: [WorkerWithRunningJob],
  })
    .overrideProvider(getQueueToken(DEVICE_STATUS_EFFECTS_QUEUE))
    .useValue({})
    .compile();
  const started = moduleRef.createNestApplication({ logger: false });
  app = started;

  enableGracefulShutdown(started, { drainTimeoutMs });
  const before = listenersBefore.get(ShutdownSignal.SIGTERM);
  const onSigterm = process.listeners('SIGTERM').find((listener) => !before?.has(listener));
  if (!onSigterm) throw new Error('no SIGTERM listener was registered');

  const server: http.Server = started.getHttpServer();
  server.on('close', httpClosed);
  await started.listen(0, '127.0.0.1');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('the server is not listening on a TCP port');
  agent = new http.Agent({ keepAlive: true });

  return {
    port: address.port,
    // Resolves when the handler re-raises the signal, its last step. process.exit throws, so a failed shutdown rejects.
    shutDown: () =>
      new Promise((resolve, reject) => {
        vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
          shutdownFinished = true;
          resolve(signal);
          return true;
        });
        vi.spyOn(process, 'exit').mockImplementation((code) => {
          shutdownFinished = true;
          const failure = new Error(`process.exit(${code})`);
          reject(failure);
          throw failure;
        });
        onSigterm('SIGTERM');
      }),
  };
}

interface Reply {
  status: number | undefined;
  connection: string | undefined;
  body: string;
}

// Settles with the reply or the request error, so a request that fails early is never an unhandled rejection.
function get(port: number, path: string): Promise<Reply | Error> {
  return new Promise((resolve) => {
    http
      .get({ port, path, agent }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, body }));
        res.on('error', resolve);
      })
      .on('error', resolve);
  });
}

describe.skipIf(skip)('enableGracefulShutdown with the real PrismaModule', () => {
  it('lets an in-flight request finish its query and ends the pg pool only after the HTTP server has closed', async () => {
    const poolEnd = vi.spyOn(Pool.prototype, 'end');
    const statement = holdStatement(REQUEST_SQL);
    const { port, shutDown } = await startApp(60_000);
    const inFlight = get(port, '/probe/querying');
    await statement.reached;

    const shutdown = shutDown();
    const late = get(port, '/probe/querying');
    await sleep(OTHER_PHASES_MS);
    statement.release();

    expect(await inFlight).toEqual({ status: 200, connection: 'close', body: '{"ok":true}' });
    expect(await late).toMatchObject({ code: 'ECONNREFUSED' });
    await expect(shutdown).resolves.toBe('SIGTERM');
    expect(poolEnd).toHaveBeenCalledTimes(1);
    const [queriedAt] = requestQueried.mock.invocationCallOrder;
    const [closedAt] = httpClosed.mock.invocationCallOrder;
    const [poolEndedAt] = poolEnd.mock.invocationCallOrder;
    expect(queriedAt).toBeLessThan(closedAt);
    expect(closedAt).toBeLessThan(poolEndedAt);
  });

  it('keeps the pool open until the BullMQ workers have finished their running jobs', async () => {
    const poolEnd = vi.spyOn(Pool.prototype, 'end');
    const statement = holdStatement(JOB_SQL);
    const { shutDown } = await startApp(60_000);
    const worker = app?.get(WorkerWithRunningJob);
    worker?.start();
    await statement.reached;

    const shutdown = shutDown().catch((error: unknown) => error);
    await sleep(OTHER_PHASES_MS);
    statement.release();

    expect(await shutdown).toBe('SIGTERM');
    expect(worker?.failure).toBeUndefined();
    expect(jobQueried).toHaveBeenCalledTimes(1);
    expect(poolEnd).toHaveBeenCalledTimes(1);
    expect(jobQueried.mock.invocationCallOrder[0]).toBeLessThan(poolEnd.mock.invocationCallOrder[0]);
  });

  it('does not wait for an open event stream', async () => {
    const { port, shutDown } = await startApp(60_000);
    const stream = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http
        .get({ port, path: '/probe/stream', agent, headers: { accept: 'text/event-stream' } }, resolve)
        .on('error', reject);
    });
    expect(stream.headers['content-type']).toBe('text/event-stream');
    const streamClosed = new Promise((resolve) => stream.on('close', resolve));

    await expect(shutDown()).resolves.toBe('SIGTERM');
    await streamClosed;
  });

  it('cuts a request still running at the drain timeout, then ends the pool', async () => {
    const poolEnd = vi.spyOn(Pool.prototype, 'end');
    const { port, shutDown } = await startApp(200);
    const stuck = get(port, '/probe/parked');
    await parkedEntered;

    await expect(shutDown()).resolves.toBe('SIGTERM');

    expect(await stuck).toMatchObject({ code: 'ECONNRESET' });
    expect(requestQueried).not.toHaveBeenCalled();
    expect(poolEnd).toHaveBeenCalledTimes(1);
    expect(httpClosed.mock.invocationCallOrder[0]).toBeLessThan(poolEnd.mock.invocationCallOrder[0]);
  });
});
