// Proves a request from a refused source creates no session and gets no reply, and an accepted one does.
import { createSocket, Socket as DgramSocket } from 'node:dgram';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { TftpServer, type TftpSession } from '../tftp-server.js';

const sockets: DgramSocket[] = [];

function makeSession(started: Buffer[]): TftpSession {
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
    start: (buffer) => started.push(buffer),
    deliverFromRemote: () => undefined,
    cycle: () => undefined,
    checkTimeout: () => undefined,
    end: () => sock.close(),
    toString: () => 'fake-session',
  };
}

async function sendRrq(port: number, filename: string): Promise<Buffer[]> {
  const client = createSocket('udp4');
  sockets.push(client);
  const replies: Buffer[] = [];
  client.on('message', (msg) => replies.push(msg));
  const payload = Buffer.concat([Buffer.from([0x00, 0x01]), Buffer.from(`${filename}\0octet\0`)]);
  await new Promise<void>((resolve, reject) => {
    client.send(payload, port, '127.0.0.1', (err) => (err ? reject(err) : resolve()));
  });
  return replies;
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
  for (const s of sockets.splice(0)) {
    try {
      s.close();
    } catch {
      /* already closed */
    }
  }
});

describe('TftpServer acceptSource', () => {
  it('creates no session and sends nothing for a refused source', async () => {
    const started: Buffer[] = [];
    const sessionFactory = vi.fn(() => makeSession(started));
    const acceptSource = vi.fn(() => false);
    const server = new TftpServer({ tftproot: '/tmp', sessionFactory, acceptSource });
    const listening = server.listen({ listenip: '127.0.0.1', listenport: 0, timeout: 0.2, retries: 1 });
    await waitFor(() => server.isRunning && server.listenport !== null);

    const replies = await sendRrq(server.listenport!, 'undionly.kpxe');
    await waitFor(() => acceptSource.mock.calls.length === 1);
    await new Promise((r) => setTimeout(r, 100));

    expect(acceptSource).toHaveBeenCalledWith('127.0.0.1');
    expect(sessionFactory).not.toHaveBeenCalled();
    expect(server.sessions.size).toBe(0);
    expect(replies).toStrictEqual([]);
    server.stop(true);
    await expect(listening).resolves.toBeUndefined();
  });

  it('creates a session for an accepted source', async () => {
    const started: Buffer[] = [];
    const sessionFactory = vi.fn(() => makeSession(started));
    const server = new TftpServer({ tftproot: '/tmp', sessionFactory, acceptSource: () => true });
    const listening = server.listen({ listenip: '127.0.0.1', listenport: 0, timeout: 0.2, retries: 1 });
    await waitFor(() => server.isRunning && server.listenport !== null);

    await sendRrq(server.listenport!, 'undionly.kpxe');
    await waitFor(() => started.length === 1);

    expect(sessionFactory).toHaveBeenCalledTimes(1);
    server.stop(true);
    await expect(listening).resolves.toBeUndefined();
  });

  it('keeps serving accepted sources after refusing one', async () => {
    const started: Buffer[] = [];
    const sessionFactory = vi.fn(() => makeSession(started));
    let accept = false;
    const acceptSource = vi.fn(() => accept);
    const server = new TftpServer({ tftproot: '/tmp', sessionFactory, acceptSource });
    const listening = server.listen({ listenip: '127.0.0.1', listenport: 0, timeout: 0.2, retries: 1 });
    await waitFor(() => server.isRunning && server.listenport !== null);

    await sendRrq(server.listenport!, 'first.bin');
    await waitFor(() => acceptSource.mock.calls.length === 1);
    accept = true;
    await sendRrq(server.listenport!, 'second.bin');
    await waitFor(() => started.length === 1);

    expect(sessionFactory).toHaveBeenCalledTimes(1);
    expect(started[0]?.toString('latin1')).toContain('second.bin');
    server.stop(true);
    await expect(listening).resolves.toBeUndefined();
  });
});
