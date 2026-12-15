import { createSocket, type Socket } from 'node:dgram';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { FakeRedisLeaseCache } from '../../dhcp/lease-store/__test__/fake-redis-lease-cache.js';
import { PXE_TRANSFER_TTL_SECONDS, classifyTftpTransfer, recordTftpTransfer } from '../tftp-link-health.js';
import { TftpServer, type TftpSession, type TftpSessionOutcome } from '../tftp-server.js';
import { TftpTimeout } from '../tftp-shared.js';

const CLIENT_IP = '198.51.100.100';
const CLIENT_MAC = '02:00:00:4f:77:25';
const IPXE_EFI_BYTES = 1_115_000;

function outcome(bytes: number, resentBytes: number, gaveUp = false): TftpSessionOutcome {
  return { bytes, resentBytes, gaveUp };
}

describe('classifyTftpTransfer', () => {
  it('flags a session the server abandoned even before any data was acked', () => {
    expect(classifyTftpTransfer(outcome(0, 0, true))).toBe(true);
  });

  it('does not judge a tsize probe, so it can neither raise nor clear the flag', () => {
    expect(classifyTftpTransfer(outcome(0, 0))).toBeNull();
  });

  it('flags the bad-fiber case where about half the data had to be resent', () => {
    expect(classifyTftpTransfer(outcome(77_804, 38_272))).toBe(true);
  });

  it('treats a full ipxe.efi download with a few resends as clean', () => {
    expect(classifyTftpTransfer(outcome(IPXE_EFI_BYTES, 3 * 1472))).toBe(false);
  });

  it('flags a resend ratio at the 5% threshold', () => {
    expect(classifyTftpTransfer(outcome(1_000_000, 50_000))).toBe(true);
    expect(classifyTftpTransfer(outcome(1_000_000, 49_000))).toBe(false);
  });
});

function cacheWithKnownDevice(): FakeRedisLeaseCache {
  const cache = new FakeRedisLeaseCache();
  cache.store.set(
    `dhcp:lease:${CLIENT_IP}`,
    JSON.stringify({ ip: CLIENT_IP, mac: CLIENT_MAC, hostname: null, expiresAt: 2_000_000_000 }),
  );
  cache.store.set('device:lookup:mac:02-00-00-4f-77-25', 'dev-157');
  return cache;
}

describe('recordTftpTransfer', () => {
  it('marks the leased device as degraded for a week', async () => {
    const cache = cacheWithKnownDevice();

    const marker = await recordTftpTransfer(cache, CLIENT_IP, outcome(77_804, 38_272));

    expect(marker).toMatchObject({ degraded: true, resentPct: 49.2, gaveUp: false, mac: CLIENT_MAC });
    expect(JSON.parse(cache.store.get('pxe:xfer:dev-157') ?? 'null')).toMatchObject({ degraded: true });
    expect(cache.ttls.get('pxe:xfer:dev-157')).toBe(PXE_TRANSFER_TTL_SECONDS);
  });

  it('clears a degraded marker once the device completes a clean transfer', async () => {
    const cache = cacheWithKnownDevice();
    await recordTftpTransfer(cache, CLIENT_IP, outcome(0, 0, true));

    await recordTftpTransfer(cache, CLIENT_IP, outcome(IPXE_EFI_BYTES, 0));

    expect(JSON.parse(cache.store.get('pxe:xfer:dev-157') ?? 'null')).toMatchObject({ degraded: false });
  });

  it('leaves an existing marker alone for a transfer too small to judge', async () => {
    const cache = cacheWithKnownDevice();
    await recordTftpTransfer(cache, CLIENT_IP, outcome(0, 0, true));

    expect(await recordTftpTransfer(cache, CLIENT_IP, outcome(0, 0))).toBeNull();

    expect(JSON.parse(cache.store.get('pxe:xfer:dev-157') ?? 'null')).toMatchObject({ degraded: true });
  });

  it('skips a client without a lease from this zone', async () => {
    const cache = new FakeRedisLeaseCache();

    expect(await recordTftpTransfer(cache, CLIENT_IP, outcome(0, 0, true))).toBeNull();

    expect(cache.store.size).toBe(0);
  });

  it('skips a leased mac that does not resolve to a known device', async () => {
    const cache = cacheWithKnownDevice();
    cache.store.delete('device:lookup:mac:02-00-00-4f-77-25');

    expect(await recordTftpTransfer(cache, CLIENT_IP, outcome(0, 0, true))).toBeNull();

    expect(cache.store.has('pxe:xfer:dev-157')).toBe(false);
  });
});

describe('TftpServer session-end reporting', () => {
  let root: string;
  const sockets: Socket[] = [];

  afterEach(() => {
    for (const sock of sockets.splice(0)) sock.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('reports a session dropped after exhausting its retries as abandoned', async () => {
    root = mkdtempSync(join(tmpdir(), 'tftp-link-health-'));
    const sessionSock = createSocket('udp4');
    const clientSock = createSocket('udp4');
    sockets.push(sessionSock, clientSock);
    let resends = 0;
    const session: TftpSession = {
      sock: sessionSock,
      host: '127.0.0.1',
      state: { resendLast: () => void (resends += 1) },
      timeoutExpectACK: true,
      retryCount: 0,
      retries: 3,
      metrics: { bytes: 2936, resentBytes: 2944, dupcount: 0, duration: 1, kbps: 0 },
      start: () => undefined,
      deliverFromRemote: () => undefined,
      cycle: () => undefined,
      checkTimeout: () => {
        throw new TftpTimeout('Timeout waiting for traffic');
      },
      end: () => undefined,
    };
    const ended: Array<{ host: string; outcome: TftpSessionOutcome }> = [];
    const server = new TftpServer({
      tftproot: root,
      sessionFactory: () => session,
      onSessionEnd: (host, result) => {
        ended.push({ host, outcome: result });
        server.stop(true);
      },
    });

    const running = server.listen({ listenip: '127.0.0.1', listenport: 0, timeout: 0.01, retries: 3 });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    const port = server.listenport;
    if (port === null) throw new Error('server did not bind a port');
    clientSock.send(Buffer.from([0, 1]), port, '127.0.0.1');
    await running;

    expect(resends).toBe(2);
    expect(ended).toEqual([{ host: '127.0.0.1', outcome: { bytes: 2936, resentBytes: 2944, gaveUp: true } }]);
  });
});
