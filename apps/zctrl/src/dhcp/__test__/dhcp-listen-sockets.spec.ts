// Proves DhcpListenSockets keeps the :67/:4011 bind ordering per engine mode and never leaves an orphan PXE socket.
// Sockets are unbound dgram sockets whose bind and setBroadcast are stubbed; nothing reaches the kernel.
import * as dgram from 'node:dgram';

import { describe, expect, it, vi } from 'vitest';

import { DhcpListenSockets } from '../dhcp-listen-sockets.js';
import type { DhcpLogger } from '../dhcp-manager-types.js';

const JOB = 'job-1';

function isThunk(value: unknown): value is () => void {
  return typeof value === 'function';
}

interface Engine {
  mode: 'AUTHORITATIVE' | 'PROXY';
  servesPxeBoot(): boolean;
}

function setup(options: { failPorts?: number[]; deferBind?: boolean } = {}) {
  const binds: number[] = [];
  const closes: number[] = [];
  const pending: Array<() => void> = [];
  let released = false;
  const logger: DhcpLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const onMessage = vi.fn();
  const createSocket = (): dgram.Socket => {
    const socket = dgram.createSocket('udp4');
    let port = 0;
    vi.spyOn(socket, 'bind').mockImplementation((...args: unknown[]) => {
      port = Number(args[0]);
      binds.push(port);
      const callback = args[2];
      if (options.failPorts?.includes(port) === true) socket.emit('error', new Error(`EADDRINUSE ${port}`));
      else if (isThunk(callback)) {
        if (options.deferBind === true) pending.push(callback);
        else callback();
      }
      return socket;
    });
    vi.spyOn(socket, 'setBroadcast').mockImplementation(() => undefined);
    vi.spyOn(socket, 'close').mockImplementation(() => {
      closes.push(port);
      return socket;
    });
    return socket;
  };
  const sockets = new DhcpListenSockets({
    logger,
    createSocket,
    isReleased: () => released,
    serverId: () => '10.0.0.1',
    onMessage,
  });
  const reconcile = async (engine: Engine): Promise<void> => {
    for (const bind of sockets.reconcile(engine, JOB)) await bind;
  };
  const release = (): void => {
    released = true;
  };
  return { sockets, binds, closes, pending, logger, onMessage, reconcile, release };
}

const proxy: Engine = { mode: 'PROXY', servesPxeBoot: () => true };
const authPxe: Engine = { mode: 'AUTHORITATIVE', servesPxeBoot: () => true };
const authPlain: Engine = { mode: 'AUTHORITATIVE', servesPxeBoot: () => false };

describe('DhcpListenSockets', () => {
  it('PROXY binds :4011 before :67 and logs the server-id', async () => {
    const { sockets, binds, logger, reconcile } = setup();

    await reconcile(proxy);

    expect(binds).toEqual([4011, 67]);
    expect(sockets.pxeBound).toBe(true);
    expect(sockets.listenSocket).not.toBeNull();
    expect(logger.info).toHaveBeenCalledWith('DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1)', { jobId: JOB });
  });

  it('PROXY keeps :67 down while :4011 fails to bind', async () => {
    const { sockets, binds, logger, reconcile } = setup({ failPorts: [4011] });

    await reconcile(proxy);

    expect(binds).toEqual([4011]);
    expect(sockets.listenSocket).toBeNull();
    expect(sockets.pxeBound).toBe(false);
    expect(logger.error).toHaveBeenCalledWith('DHCP bind failed on 0.0.0.0:4011: EADDRINUSE 4011', { jobId: JOB });
  });

  it('AUTHORITATIVE with PXE binds :67 then :4011, and a :67 failure never binds :4011', async () => {
    const good = setup();
    await good.reconcile(authPxe);
    expect(good.binds).toEqual([67, 4011]);

    const failing = setup({ failPorts: [67] });
    await failing.reconcile(authPxe);
    expect(failing.binds).toEqual([67]);
    expect(failing.sockets.pxeBound).toBe(false);
  });

  it('unbinds :4011 once the engine stops serving PXE and leaves :67 bound', async () => {
    const { sockets, binds, closes, reconcile } = setup();
    await reconcile(authPxe);

    await reconcile(authPlain);

    expect(binds).toEqual([67, 4011]);
    expect(closes).toEqual([4011]);
    expect(sockets.pxeBound).toBe(false);
    expect(sockets.listenSocket).not.toBeNull();
  });

  it('closes a socket whose bind completes after release', async () => {
    const { sockets, closes, pending, reconcile, release } = setup({ deferBind: true });
    const pass = reconcile(authPlain);

    release();
    pending.shift()?.();
    await pass;

    expect(closes).toEqual([67]);
    expect(sockets.listenSocket).toBeNull();
  });

  it('routes messages with the port flag and unbinds both ports', async () => {
    const { sockets, onMessage, closes, reconcile } = setup();
    await reconcile(proxy);
    const listen = sockets.listenSocket;
    const rinfo: dgram.RemoteInfo = { address: '10.0.0.9', port: 68, family: 'IPv4', size: 1 };

    listen?.emit('message', Buffer.from([1]), rinfo);
    sockets.unbindPort(67, JOB);
    sockets.unbindPort(4011, JOB);

    expect(onMessage).toHaveBeenCalledWith(listen, Buffer.from([1]), rinfo, JOB, false);
    expect(closes).toEqual([67, 4011]);
    expect(sockets.listenSocket).toBeNull();
    expect(sockets.pxeBound).toBe(false);
  });
});
