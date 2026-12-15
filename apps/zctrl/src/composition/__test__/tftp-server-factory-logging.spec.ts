// Pins the Nest log lines (method, message, context) of a TftpServer built through buildTftpServerDeps.
// The manager and wrapper classes are captured so the production server factory runs without binding port 69.
import { createSocket, type Socket } from 'node:dgram';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConsoleLogger, Logger, type LoggerService } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TftpManagerDeps } from '../../tftp/tftp-manager.service.js';
import { TftpException } from '../../tftp/tftp-shared.js';
import type { TftpServerFactory, TftpServerLike } from '../../tftp/tftp-wrapper.js';
import { buildTftpServerDeps } from '../tftp-server-factory.js';

const captured = vi.hoisted(() => {
  const managerDeps: TftpManagerDeps[] = [];
  const serverFactories: TftpServerFactory[] = [];
  return { managerDeps, serverFactories };
});

vi.mock('../../tftp/tftp-manager.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tftp/tftp-manager.service.js')>();
  class CapturingManager {
    constructor(deps: TftpManagerDeps) {
      captured.managerDeps.push(deps);
    }
  }
  return { ...actual, TFTPServerManager: CapturingManager };
});

vi.mock('../../tftp/tftp-wrapper.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tftp/tftp-wrapper.js')>();
  class CapturingWrapper {
    constructor(_config: unknown, _jobId: string, deps: { serverFactory: TftpServerFactory }) {
      captured.serverFactories.push(deps.serverFactory);
    }
  }
  return { ...actual, AsyncTftpyServerWrapper: CapturingWrapper };
});

type Level = 'debug' | 'log' | 'warn' | 'error';
const LEVELS: readonly Level[] = ['debug', 'log', 'warn', 'error'];
const CONTEXT = 'tftpy.TftpServer';
const isRoot = process.getuid?.() === 0;

const sink: unknown[][] = [];
const recordingService: LoggerService = {
  debug: (message: unknown, ...params: unknown[]) => void sink.push(['debug', message, ...params]),
  log: (message: unknown, ...params: unknown[]) => void sink.push(['log', message, ...params]),
  warn: (message: unknown, ...params: unknown[]) => void sink.push(['warn', message, ...params]),
  error: (message: unknown, ...params: unknown[]) => void sink.push(['error', message, ...params]),
};

let root = '';
const clients: Socket[] = [];
const running: { server: TftpServerLike; listening: Promise<void> }[] = [];

function productionServerFactory(): TftpServerFactory {
  captured.managerDeps.length = 0;
  captured.serverFactories.length = 0;
  buildTftpServerDeps().createManager('job-pin');
  const [deps] = captured.managerDeps;
  if (deps === undefined) throw new Error('manager not constructed');
  deps.createWrapper({ tftpRootDir: root, host: '127.0.0.1', port: 0 }, 'job-pin');
  const [factory] = captured.serverFactories;
  if (factory === undefined) throw new Error('wrapper not constructed');
  return factory;
}

function buildServer(tftproot: string): TftpServerLike {
  return productionServerFactory()('job-pin', null, tftproot);
}

function protoCalls(): unknown[][] {
  const rows: { order: number; row: unknown[] }[] = [];
  for (const level of LEVELS) {
    const spy = vi.mocked(Logger.prototype[level]);
    spy.mock.calls.forEach((args, i) =>
      rows.push({ order: spy.mock.invocationCallOrder[i] ?? 0, row: [level, ...args] }),
    );
  }
  return rows.sort((a, b) => a.order - b.order).map(({ row }) => row);
}

function expectLines(expected: [Level, string][]): void {
  expect(protoCalls()).toEqual(expected);
  expect(sink).toEqual(expected.map(([level, message]) => [level, message, CONTEXT]));
}

function expectLinesAt(level: Level, messages: string[]): void {
  expect(protoCalls().filter(([row]) => row === level)).toEqual(messages.map((message) => [level, message]));
  const serviceRow = (message: string): unknown[] =>
    level === 'error' ? [level, message, undefined, CONTEXT] : [level, message, CONTEXT];
  expect(sink.filter(([row]) => row === level)).toEqual(messages.map(serviceRow));
}

function boundPort(server: TftpServerLike): number {
  const address = server.sock?.getsockname();
  if (typeof address !== 'object' || address === null || !('port' in address) || typeof address.port !== 'number') {
    throw new Error('server not bound');
  }
  return address.port;
}

async function sendFromClient(port: number, payload: Buffer): Promise<number> {
  const client = createSocket('udp4');
  clients.push(client);
  await new Promise<void>((done) => client.bind(0, '127.0.0.1', done));
  await new Promise<void>((done, reject) => {
    client.send(payload, port, '127.0.0.1', (err) => (err ? reject(err) : done()));
  });
  return client.address().port;
}

async function listeningServer(retries: number): Promise<{ server: TftpServerLike; listening: Promise<void> }> {
  const server = buildServer(root);
  const listening = server.listen({ listenip: '127.0.0.1', listenport: 0, timeout: 0.2, retries });
  running.push({ server, listening });
  await waitFor(() => server.isRunning.isSet() && server.sock !== null);
  return { server, listening };
}

function rrq(filename: string): Buffer {
  return Buffer.concat([Buffer.from([0x00, 0x01]), Buffer.from(`${filename}\0octet\0`)]);
}

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for condition');
}

function constructorLines(dir: string): [Level, string][] {
  return [
    ['debug', `tftproot ${dir} does exist`],
    ['debug', `tftproot ${dir} is a directory`],
    ['debug', `tftproot ${dir} is readable`],
    ['debug', `tftproot ${dir} is writable`],
  ];
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tftp-factory-logging-'));
  sink.length = 0;
  Logger.overrideLogger(recordingService);
  for (const level of LEVELS) vi.spyOn(Logger.prototype, level);
});

afterEach(async () => {
  const servers = running.splice(0);
  for (const { server } of servers) server.stop({ now: true });
  await Promise.allSettled(servers.map(({ listening }) => listening));
  for (const client of clients.splice(0)) client.close();
  vi.restoreAllMocks();
  Logger.overrideLogger(new ConsoleLogger());
  chmodSync(root, 0o755);
  rmSync(root, { recursive: true, force: true });
});

describe('tftp server factory logging through Nest', () => {
  it('logs the readable and writable root checks at debug with the tftpy context', () => {
    buildServer(root);
    expectLines(constructorLines(root));
  });

  it.skipIf(isRoot)('warns when the root is not writable', () => {
    chmodSync(root, 0o555);
    buildServer(root);
    expectLines([
      ['debug', `tftproot ${root} does exist`],
      ['debug', `tftproot ${root} is a directory`],
      ['debug', `tftproot ${root} is readable`],
      ['warn', `The tftproot ${root} is not writable`],
    ]);
  });

  it.skipIf(isRoot)('logs exist and directory before rejecting an unreadable root', () => {
    chmodSync(root, 0o000);
    const error = thrownBy(() => buildServer(root));
    expect(error).toBeInstanceOf(TftpException);
    expect(error).toHaveProperty('message', 'The tftproot must be readable');
    expectLines([
      ['debug', `tftproot ${root} does exist`],
      ['debug', `tftproot ${root} is a directory`],
    ]);
  });

  it('rejects a missing root without logging', () => {
    const error = thrownBy(() => buildServer(join(root, 'missing')));
    expect(error).toBeInstanceOf(TftpException);
    expect(error).toHaveProperty('message', 'The tftproot does not exist.');
    expectLines([]);
  });

  it('logs existence before rejecting a root that is a file', () => {
    const file = join(root, 'file');
    writeFileSync(file, 'x');
    const error = thrownBy(() => buildServer(file));
    expect(error).toBeInstanceOf(TftpException);
    expect(error).toHaveProperty('message', 'The tftproot must be a directory.');
    expectLines([['debug', `tftproot ${file} does exist`]]);
  });

  it('logs the listen and immediate shutdown lines', async () => {
    const server = buildServer(root);
    const listening = server.listen({ listenip: '127.0.0.1', listenport: 0, timeout: 0.2, retries: 1 });
    await waitFor(() => server.isRunning.isSet());
    server.stop({ now: true });
    await expect(listening).resolves.toBeUndefined();
    expectLines([
      ...constructorLines(root),
      ['log', 'Server requested on ip 127.0.0.1, port 0'],
      ['log', 'Starting receive loop...'],
      ['log', 'Shutting down now. Session count: 0'],
      ['debug', 'server returning from while loop'],
    ]);
  });

  it('logs the graceful shutdown line', async () => {
    const server = buildServer(root);
    const listening = server.listen({ listenip: '127.0.0.1', listenport: 0, timeout: 0.2, retries: 1 });
    await waitFor(() => server.isRunning.isSet());
    server.stop({ now: false });
    await expect(listening).resolves.toBeUndefined();
    expectLines([
      ...constructorLines(root),
      ['log', 'Server requested on ip 127.0.0.1, port 0'],
      ['log', 'Starting receive loop...'],
      ['log', 'In graceful shutdown mode and all sessions complete.'],
      ['debug', 'server returning from while loop'],
    ]);
  });

  it('logs a fatal session exception at error as root or not', async () => {
    const { server, listening } = await listeningServer(1);
    const clientPort = await sendFromClient(boundPort(server), Buffer.from([0x00, 0x09, 0x00, 0x00]));
    await waitFor(() => sink.some(([level]) => level === 'error'));
    server.stop({ now: true });
    await expect(listening).resolves.toBeUndefined();
    expectLinesAt('error', [`Fatal exception thrown from session 127.0.0.1:${clientPort}: Unsupported opcode: 9`]);
    expectLinesAt('warn', []);
  });

  it('logs an unacknowledged transfer at warn, then at error when it gives up, as root or not', async () => {
    writeFileSync(join(root, 'boot.bin'), Buffer.alloc(2048, 0x41));
    const { server, listening } = await listeningServer(2);
    await sendFromClient(boundPort(server), rrq('boot.bin'));
    await waitFor(() => sink.some(([level]) => level === 'error'));
    server.stop({ now: true });
    await expect(listening).resolves.toBeUndefined();
    expectLinesAt('warn', ['Timeout waiting for traffic']);
    expectLinesAt('error', ['Timeout waiting for traffic']);
  });
});
