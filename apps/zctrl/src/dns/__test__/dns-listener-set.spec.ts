// Pins listener lifecycle order (UDP binds before TCP, a released check before each bind, close UDP, TCP, conns) and DnsListenerSet state.
// Real dgram sockets with bind stubbed (never bound), EventEmitter-backed TCP fakes, one shared event log.
import * as dgram from 'node:dgram';
import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { DnsListenerSet } from '../dns-listener-set.js';
import type { ResolveDeps } from '../dns-server-resolve.js';
import { DnsServerService } from '../dns-server.service.js';
import { defaultDnsConfig, type DnsConfig } from '../dns.config.js';
import type { TcpConn, TcpServer } from '../tcp-listener.js';

const INTERFACES = [
  { interface: 'eth0', ip: '10.0.0.1' },
  { interface: 'eth1', ip: '172.16.0.1' },
];

function makeConfig(overrides: Partial<DnsConfig> = {}): DnsConfig {
  return {
    ...defaultDnsConfig({ BRIDGE_HOSTNAME: 'zctrl-1' }),
    enabled: true,
    upstreamResolvers: ['1.1.1.1'],
    pollMs: 1000,
    hostnames: [],
    cacheSize: 0,
    ...overrides,
  };
}

class FakeConn extends EventEmitter implements TcpConn {
  constructor(private readonly events: string[]) {
    super();
  }
  write(): unknown {
    return true;
  }
  destroy(): unknown {
    this.events.push('conn-destroy');
    return this;
  }
  setTimeout(): unknown {
    return this;
  }
}

class FakeTcpServer extends EventEmitter implements TcpServer {
  private listenIp = '';
  constructor(private readonly events: string[]) {
    super();
  }
  listen(_port: number, host: string, _backlog: number, callback: () => void): unknown {
    this.listenIp = host;
    this.events.push(`tcp-listen:${host}`);
    callback();
    return this;
  }
  close(): unknown {
    this.events.push(`tcp-close:${this.listenIp}`);
    return this;
  }
}

interface SocketOpts {
  holdUdpBindOn?: string;
  failUdpBind?: boolean;
}

function makeSocket(events: string[], pendingUdpBinds: Array<() => void>, opts: SocketOpts): dgram.Socket {
  events.push('udp-create');
  const socket = dgram.createSocket('udp4');
  let boundIp = '';
  vi.spyOn(socket, 'bind').mockImplementation((...args: unknown[]) => {
    const ip = args[1];
    const callback = args[2];
    if (typeof ip === 'string') boundIp = ip;
    events.push(`udp-bind:${boundIp}`);
    if (opts.failUdpBind === true) {
      socket.emit('error', new Error('EADDRINUSE'));
    } else if (typeof callback === 'function') {
      const run = (): void => {
        callback();
      };
      if (boundIp === opts.holdUdpBindOn) pendingUdpBinds.push(run);
      else run();
    }
    return socket;
  });
  const realClose = socket.close.bind(socket);
  vi.spyOn(socket, 'close').mockImplementation(() => {
    events.push(`udp-close:${boundIp}`);
    return realClose();
  });
  return socket;
}

interface Harness {
  service: DnsServerService;
  events: string[];
  tcpServers: FakeTcpServer[];
  pendingUdpBinds: Array<() => void>;
}

function buildHarness(opts: SocketOpts = {}): Harness {
  const events: string[] = [];
  const tcpServers: FakeTcpServer[] = [];
  const pendingUdpBinds: Array<() => void> = [];
  const service = new DnsServerService({
    config: makeConfig(),
    listInterfaces: () => INTERFACES,
    createSocket: () => makeSocket(events, pendingUdpBinds, opts),
    createTcpServer: () => {
      events.push('tcp-create');
      const server = new FakeTcpServer(events);
      tcpServers.push(server);
      return server;
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  return { service, events, tcpServers, pendingUdpBinds };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('DnsServerService listener lifecycle order', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('binds every UDP listener before any TCP listener', async () => {
    vi.useFakeTimers();
    const { service, events } = buildHarness();

    const start = service.start('job-1');
    await flush();

    expect(events).toEqual([
      'udp-create',
      'udp-bind:10.0.0.1',
      'udp-create',
      'udp-bind:172.16.0.1',
      'tcp-create',
      'tcp-listen:10.0.0.1',
      'tcp-create',
      'tcp-listen:172.16.0.1',
    ]);

    await service.stop('job-1');
    await start;
  });

  it('closes UDP listeners, then TCP listeners, then live TCP connections on stop()', async () => {
    vi.useFakeTimers();
    const { service, events, tcpServers } = buildHarness();

    const start = service.start('job-1');
    await flush();
    const conn = new FakeConn(events);
    tcpServers[0]?.emit('connection', conn);
    events.length = 0;

    await service.stop('job-1');
    await start;

    expect(events).toEqual([
      'udp-close:10.0.0.1',
      'udp-close:172.16.0.1',
      'tcp-close:10.0.0.1',
      'tcp-close:172.16.0.1',
      'conn-destroy',
    ]);
  });

  it('creates no further listener once stop() lands during an in-flight UDP bind', async () => {
    vi.useFakeTimers();
    const { service, events, pendingUdpBinds } = buildHarness({ holdUdpBindOn: '10.0.0.1' });

    const start = service.start('job-1');
    await flush();
    expect(pendingUdpBinds).toHaveLength(1);

    await service.stop('job-1');
    pendingUdpBinds[0]?.();
    await flush();
    await start;

    expect(events).toEqual(['udp-create', 'udp-bind:10.0.0.1', 'udp-close:10.0.0.1']);
  });

  it('rebinds every listener on a second start() after stop() cleared the maps', async () => {
    vi.useFakeTimers();
    const { service, events } = buildHarness();

    const first = service.start('job-1');
    await flush();
    await service.stop('job-1');
    await first;
    events.length = 0;

    const second = service.start('job-2');
    await flush();

    expect(events.filter((e) => e.endsWith('-create'))).toEqual([
      'udp-create',
      'udp-create',
      'tcp-create',
      'tcp-create',
    ]);

    await service.stop('job-2');
    await second;
  });
});

interface SetHarness {
  set: DnsListenerSet;
  events: string[];
  tcpServers: FakeTcpServer[];
  logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
  release(): void;
}

function buildSet(opts: SocketOpts & { config?: DnsConfig } = {}): SetHarness {
  const events: string[] = [];
  const tcpServers: FakeTcpServer[] = [];
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const config = opts.config ?? makeConfig();
  let released = false;
  const set = new DnsListenerSet({
    logger,
    createSocket: () => makeSocket(events, [], opts),
    createTcpServer: () => {
      events.push('tcp-create');
      const server = new FakeTcpServer(events);
      tcpServers.push(server);
      return server;
    },
    isReleased: () => released,
    currentResolveDeps: () => null,
    currentConfig: () => config,
  });
  return {
    set,
    events,
    tcpServers,
    logger,
    release: () => {
      released = true;
    },
  };
}

function resolveDeps(): ResolveDeps {
  return {
    owned: new Set(),
    authoritativeSuffix: '.lan',
    ttlSeconds: 60,
    upstreams: [],
    timeoutMs: 1000,
    forward: () => Promise.reject(new Error('unused')),
    cache: undefined,
    maxTtlSeconds: 3600,
    affinity: { udp: -1, tcp: -1 },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    jobId: 'job-1',
    recordsLookup: null,
    recordsDomains: new Set(),
    servedCidrs: () => [],
  };
}

describe('DnsListenerSet', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('binds missing UDP then TCP listeners and reports the new counts', async () => {
    const { set, events } = buildSet();

    expect(set.isEmpty()).toBe(true);
    await expect(set.bindMissing(INTERFACES, resolveDeps(), 'job-1')).resolves.toEqual({ newUdp: 2, newTcp: 2 });
    expect(set.isEmpty()).toBe(false);
    expect(set.unboundIps(INTERFACES)).toEqual([]);

    events.length = 0;
    await expect(set.bindMissing(INTERFACES, resolveDeps(), 'job-1')).resolves.toEqual({ newUdp: 0, newTcp: 0 });
    expect(events).toEqual([]);
  });

  it('returns null without creating a listener once released', async () => {
    const { set, events, release } = buildSet();
    release();

    await expect(set.bindMissing(INTERFACES, resolveDeps(), 'job-1')).resolves.toBeNull();
    expect(events).toEqual([]);
  });

  it('logs a failing UDP bind once and keeps reporting the IP as unbound', async () => {
    const { set, logger } = buildSet({ failUdpBind: true });

    await expect(set.bindMissing(INTERFACES, resolveDeps(), 'job-1')).resolves.toEqual({ newUdp: 0, newTcp: 2 });
    await expect(set.bindMissing(INTERFACES, resolveDeps(), 'job-1')).resolves.toEqual({ newUdp: 0, newTcp: 0 });

    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(set.unboundIps(INTERFACES)).toEqual(['10.0.0.1', '172.16.0.1']);
  });

  it('unbinds only departed IPs, UDP before TCP, and logs each', async () => {
    const { set, events, logger } = buildSet();
    await set.bindMissing(INTERFACES, resolveDeps(), 'job-1');
    events.length = 0;

    set.unbindDeparted(new Set(['10.0.0.1']), 'job-1');

    expect(events).toEqual(['udp-close:172.16.0.1', 'tcp-close:172.16.0.1']);
    expect(logger.info).toHaveBeenCalledWith('DNS unbound departed UDP listener on 172.16.0.1:53', { jobId: 'job-1' });
    expect(logger.info).toHaveBeenCalledWith('DNS unbound departed TCP listener on 172.16.0.1:53', { jobId: 'job-1' });
    expect(set.unboundIps(INTERFACES)).toEqual(['172.16.0.1']);

    set.unbindDeparted(new Set(), 'job-1');
    expect(set.isEmpty()).toBe(true);
  });

  it('reads the live connection count at connection time to enforce tcpMaxConnections', async () => {
    const { set, events, tcpServers } = buildSet({ config: makeConfig({ tcpMaxConnections: 1 }) });
    await set.bindMissing([{ interface: 'eth0', ip: '10.0.0.1' }], resolveDeps(), 'job-1');
    events.length = 0;

    const first = new FakeConn(events);
    tcpServers[0]?.emit('connection', first);
    tcpServers[0]?.emit('connection', new FakeConn(events));
    expect(events).toEqual(['conn-destroy']);

    first.emit('close');
    events.length = 0;
    tcpServers[0]?.emit('connection', new FakeConn(events));
    expect(events).toEqual([]);
  });

  it('closes everything and forgets bind failures on closeAll()', async () => {
    const { set, events, tcpServers } = buildSet();
    await set.bindMissing(INTERFACES, resolveDeps(), 'job-1');
    tcpServers[1]?.emit('connection', new FakeConn(events));
    events.length = 0;

    set.closeAll();

    expect(events).toEqual([
      'udp-close:10.0.0.1',
      'udp-close:172.16.0.1',
      'tcp-close:10.0.0.1',
      'tcp-close:172.16.0.1',
      'conn-destroy',
    ]);
    expect(set.isEmpty()).toBe(true);
  });
});
