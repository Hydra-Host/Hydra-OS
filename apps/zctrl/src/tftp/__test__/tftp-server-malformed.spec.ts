import { createSocket, Socket as DgramSocket } from 'node:dgram';

import { afterEach, describe, expect, it } from 'vitest';

import { StructUnpackError, UnicodeDecodeError } from '../tftp-packet-types.js';
import { TftpServer, type TftpSession } from '../tftp-server.js';
import { TftpValueError } from '../tftp-states.js';

const started: Buffer[] = [];
const sockets: DgramSocket[] = [];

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

async function sendFrom(port: number, payload: Buffer): Promise<void> {
  const client = createSocket('udp4');
  await new Promise<void>((resolve, reject) => {
    client.send(payload, port, '127.0.0.1', (err) => {
      client.close();
      if (err) reject(err);
      else resolve();
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for condition');
}

afterEach(() => {
  started.length = 0;
  for (const s of sockets.splice(0)) {
    try {
      s.close();
    } catch {
      /* already closed */
    }
  }
});

describe('TftpServer receive loop — malformed datagram containment', () => {
  it.each([
    ['StructUnpackError', () => new StructUnpackError('unpack requires a buffer of 2 bytes')],
    ['UnicodeDecodeError', () => new UnicodeDecodeError('bad filename encoding')],
    ['TftpValueError', () => new TftpValueError('invalid integer: "x"')],
  ])('drops a %s request and keeps serving the next client', async (_name, makeError) => {
    let first = true;
    const server = new TftpServer({
      tftproot: '/tmp',
      sessionFactory: () =>
        makeSession((buffer) => {
          started.push(buffer);
          if (first) {
            first = false;
            throw makeError();
          }
        }),
    });

    const listening = server.listen({ listenip: '127.0.0.1', listenport: 0, timeout: 0.2, retries: 1 });
    await waitFor(() => server.isRunning && server.listenport !== null);
    const port = server.listenport!;

    await sendFrom(port, Buffer.from([0x00, 0x01, 0x62, 0x61, 0x64]));
    await waitFor(() => started.length === 1);

    await sendFrom(port, Buffer.from([0x00, 0x01, 0x6f, 0x6b, 0x00]));
    await waitFor(() => started.length === 2);

    expect(server.isRunning).toBe(true);
    server.stop(true);
    await expect(listening).resolves.toBeUndefined();
  });

  it('still treats an unexpected error as fatal (crash parity)', async () => {
    const server = new TftpServer({
      tftproot: '/tmp',
      sessionFactory: () =>
        makeSession(() => {
          started.push(Buffer.alloc(0));
          throw new TypeError('unexpected');
        }),
    });

    const listening = server.listen({ listenip: '127.0.0.1', listenport: 0, timeout: 0.2, retries: 1 });
    await waitFor(() => server.isRunning && server.listenport !== null);

    await sendFrom(server.listenport!, Buffer.from([0x00, 0x01, 0x62, 0x61, 0x64]));

    await expect(listening).rejects.toThrow(TypeError);
  });
});

describe('TftpServer receive loop — session socket errors', () => {
  it('ends only the session whose socket errored and keeps serving', async () => {
    const server = new TftpServer({
      tftproot: '/tmp',
      sessionFactory: () => makeSession((buffer) => started.push(buffer)),
    });

    const listening = server.listen({ listenip: '127.0.0.1', listenport: 0, timeout: 0.2, retries: 1 });
    let settled = false;
    void listening.then(
      () => (settled = true),
      () => (settled = true),
    );
    await waitFor(() => server.isRunning && server.listenport !== null);
    const port = server.listenport!;

    await sendFrom(port, Buffer.from([0x00, 0x01, 0x61, 0x00]));
    await sendFrom(port, Buffer.from([0x00, 0x01, 0x62, 0x00]));
    await waitFor(() => server.sessions.size === 2);

    const [[erroredKey, erroredSession] = [], [survivorKey, survivorSession] = []] = [...server.sessions];
    expect(() => erroredSession!.sock.emit('error', new Error('socket failure'))).not.toThrow();

    await waitFor(() => !server.sessions.has(erroredKey!));
    expect(server.sessions.get(survivorKey!)).toBe(survivorSession);
    expect(server.isRunning).toBe(true);
    expect(settled).toBe(false);

    await sendFrom(port, Buffer.from([0x00, 0x01, 0x63, 0x00]));
    await waitFor(() => started.length === 3);
    expect(server.sessions.size).toBe(2);

    server.stop(true);
    await expect(listening).resolves.toBeUndefined();
  });
});
