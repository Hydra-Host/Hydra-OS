// Proves TftpServer logs through an injected LoggerPort at the mapped levels, and through NULL_LOGGER otherwise.
// Real loopback sockets on ephemeral ports with fake sessions, as in tftp-server-malformed.spec.ts.
import { createSocket, Socket as DgramSocket } from 'node:dgram';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

import { Logger } from '@nestjs/common';
import type { LoggerPort } from '@repo/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StructUnpackError } from '../tftp-packet-types.js';
import { TftpServer, type TftpSession } from '../tftp-server.js';
import { TftpException } from '../tftp-shared.js';
import { resolveTftpPath } from '../tftp-states.js';

type Row = [string, ...unknown[]];
const NEST_LEVELS: readonly ('debug' | 'log' | 'warn' | 'error' | 'verbose' | 'fatal')[] = [
  'debug',
  'log',
  'warn',
  'error',
  'verbose',
  'fatal',
];
const isRoot = process.getuid?.() === 0;

const rows: Row[] = [];
const sockets: DgramSocket[] = [];
const recordingLogger: LoggerPort = {
  debug: (...args) => void rows.push(['debug', ...args]),
  info: (...args) => void rows.push(['info', ...args]),
  warn: (...args) => void rows.push(['warn', ...args]),
  error: (...args) => void rows.push(['error', ...args]),
};

let root = '';

function makeSession(onStart: (buffer: Buffer) => void): TftpSession {
  const sock = createSocket('udp4');
  sockets.push(sock);
  return {
    sock,
    host: '127.0.0.1',
    state: null,
    timeoutExpectACK: false,
    retryCount: 0,
    retries: 3,
    metrics: { bytes: 0, resentBytes: 0, dupcount: 0, duration: 0, kbps: 0 },
    start: onStart,
    deliverFromRemote: () => undefined,
    cycle: () => undefined,
    checkTimeout: () => undefined,
    end: () => sock.close(),
    toString: () => 'fake-session',
  };
}

async function sendFrom(port: number, payload: Buffer): Promise<number> {
  const client = createSocket('udp4');
  await new Promise<void>((done) => client.bind(0, '127.0.0.1', done));
  const clientPort = client.address().port;
  await new Promise<void>((done, reject) => {
    client.send(payload, port, '127.0.0.1', (err) => {
      client.close();
      if (err) reject(err);
      else done();
    });
  });
  return clientPort;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for condition');
}

function serverPort(server: TftpServer): number {
  if (server.listenport === null) throw new Error('server not listening');
  return server.listenport;
}

function nestCallCount(): number {
  return NEST_LEVELS.reduce((total, level) => total + vi.mocked(Logger.prototype[level]).mock.calls.length, 0);
}

function sessionListed(): boolean {
  return rows.some(([, message]) => message === 'Session list is now [...]');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tftp-logger-port-'));
  rows.length = 0;
  for (const level of NEST_LEVELS) vi.spyOn(Logger.prototype, level);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const s of sockets.splice(0)) {
    try {
      s.close();
    } catch (error) {
      void error;
    }
  }
  chmodSync(root, 0o755);
  rmSync(root, { recursive: true, force: true });
});

describe('TftpServer with an injected LoggerPort', () => {
  it('logs the root checks at debug with the message only', () => {
    new TftpServer({ tftproot: root, sessionFactory: () => makeSession(() => undefined), logger: recordingLogger });
    expect(rows).toEqual([
      ['debug', `tftproot ${root} does exist`],
      ['debug', `tftproot ${root} is a directory`],
      ['debug', `tftproot ${root} is readable`],
      ['debug', `tftproot ${root} is writable`],
    ]);
    expect(nestCallCount()).toBe(0);
  });

  it.skipIf(isRoot)('logs a non-writable root at warn', () => {
    chmodSync(root, 0o555);
    new TftpServer({ tftproot: root, sessionFactory: () => makeSession(() => undefined), logger: recordingLogger });
    expect(rows.at(-1)).toEqual(['warn', `The tftproot ${root} is not writable`]);
  });

  it('maps Nest log to info across a malformed request and session teardown', async () => {
    const server = new TftpServer({
      tftproot: root,
      sessionFactory: () =>
        makeSession(() => {
          throw new StructUnpackError('unpack requires a buffer of 2 bytes');
        }),
      logger: recordingLogger,
    });
    rows.length = 0;
    const listening = server.listen({ listenip: '127.0.0.1', listenport: 0, timeout: 0.2, retries: 1 });
    await waitFor(() => server.isRunning && server.listenport !== null);

    const clientPort = await sendFrom(serverPort(server), Buffer.from([0x00, 0x01, 0x62, 0x61, 0x64]));
    await waitFor(sessionListed);
    expect(server.isRunning).toBe(true);
    expect(server.sessions.size).toBe(0);
    server.stop(true);
    await expect(listening).resolves.toBeUndefined();

    const key = `127.0.0.1:${clientPort}`;
    expect(rows).toEqual([
      ['info', 'Server requested on ip 127.0.0.1, port 0'],
      ['info', 'Starting receive loop...'],
      ['debug', 'Data ready on our main socket'],
      ['debug', 'Read 5 bytes'],
      ['debug', `Creating new server context for session key = ${key}`],
      ['warn', `Discarding malformed request from ${key}: unpack requires a buffer of 2 bytes`],
      ['info', 'Currently handling these sessions:'],
      ['info', '    fake-session'],
      ['info', ''],
      ['info', `Session ${key} complete`],
      ['debug', 'Gathering up metrics from session before deleting'],
      ['info', 'Duration too short, rate undetermined'],
      ['info', '0.00 bytes in resent data'],
      ['info', '0 duplicate packets'],
      ['debug', `Deleting session ${key}`],
      ['debug', 'Session list is now [...]'],
      ['info', 'Shutting down now. Session count: 0'],
      ['debug', 'server returning from while loop'],
    ]);
    expect(nestCallCount()).toBe(0);
  });

  it('logs a TftpException from a new session at error', async () => {
    const server = new TftpServer({
      tftproot: root,
      sessionFactory: () =>
        makeSession(() => {
          throw new TftpException('boom');
        }),
      logger: recordingLogger,
    });
    const listening = server.listen({ listenip: '127.0.0.1', listenport: 0, timeout: 0.2, retries: 1 });
    await waitFor(() => server.isRunning && server.listenport !== null);

    const clientPort = await sendFrom(serverPort(server), Buffer.from([0x00, 0x01, 0x61, 0x00]));
    await waitFor(sessionListed);
    server.stop(true);
    await expect(listening).resolves.toBeUndefined();

    expect(rows).toContainEqual(['error', `Fatal exception thrown from session 127.0.0.1:${clientPort}: boom`]);
  });
});

describe('TftpServer without a logger', () => {
  it('constructs with NULL_LOGGER and logs nothing through Nest', () => {
    expect(() => new TftpServer({ tftproot: root, sessionFactory: () => makeSession(() => undefined) })).not.toThrow();
    expect(nestCallCount()).toBe(0);
  });

  it('keeps serving after a malformed request and stays fatal on an unknown error', async () => {
    let first = true;
    const started: Buffer[] = [];
    const server = new TftpServer({
      tftproot: root,
      sessionFactory: () =>
        makeSession((buffer) => {
          started.push(buffer);
          if (first) {
            first = false;
            throw new StructUnpackError('unpack requires a buffer of 2 bytes');
          }
          throw new TypeError('unexpected');
        }),
    });
    const listening = server.listen({ listenip: '127.0.0.1', listenport: 0, timeout: 0.2, retries: 1 });
    await waitFor(() => server.isRunning && server.listenport !== null);

    await sendFrom(serverPort(server), Buffer.from([0x00, 0x01, 0x62, 0x61, 0x64]));
    await waitFor(() => started.length === 1 && server.sessions.size === 0);
    expect(server.isRunning).toBe(true);

    await sendFrom(serverPort(server), Buffer.from([0x00, 0x01, 0x6f, 0x6b, 0x00]));
    await expect(listening).rejects.toThrow(TypeError);
    server.sock?.close();
    expect(nestCallCount()).toBe(0);
  });

  it('resolves the root and keeps path containment', () => {
    const server = new TftpServer({
      tftproot: relative(process.cwd(), root),
      sessionFactory: () => makeSession(() => undefined),
    });
    expect(server.root).toBe(resolve(root));
    expect(resolveTftpPath(server.root, 'pxe/boot.efi')).toEqual({ abspath: join(root, 'pxe/boot.efi'), inRoot: true });
    expect(resolveTftpPath(server.root, '../../etc/passwd').inRoot).toBe(false);
    expect(resolveTftpPath(server.root, '/').inRoot).toBe(false);
  });

  it('rejects a missing root with the same error', () => {
    expect(
      () => new TftpServer({ tftproot: join(root, 'missing'), sessionFactory: () => makeSession(() => undefined) }),
    ).toThrow(new TftpException('The tftproot does not exist.'));
  });
});
