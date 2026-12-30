// Pins the observable behaviour of dns-server.service.ts: response bytes, log lines and fake socket calls.
// Setup: in-memory UDP/TCP fakes, scripted forwarders and config sources, fake timers; no real sockets.
import type * as dgram from 'node:dgram';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getErrorMessage } from '../../common/error-utils.js';
import type * as loggerModule from '../../logger/logger.service.js';
import { DnsCache } from '../cache.js';
import type { DnsConfigAtomValue, DnsPrefixOverrideAtomValue } from '../dns-atom-value.schema.js';
import type {
  DnsConfigSource,
  DnsPrefixOverrideReadResult,
  DnsZoneConfigReadResult,
} from '../dns-config-source.port.js';
import { DnsRecordsLookup } from '../dns-records-reader.js';
import type { DnsRecordEntry, DnsRecordsAtomValue } from '../dns-records-reader.schema.js';
import * as dnsServer from '../dns-server.service.js';
import {
  BOOT_HOST_LABEL,
  DnsServerService,
  buildOwnedNames,
  isPrivateIpv4,
  resolveQuery,
  toDnsLabel,
  type DnsRecordsReadResult,
  type DnsServerDeps,
  type ResolveDeps,
} from '../dns-server.service.js';
import type { DnsConfig } from '../dns.config.js';
import { ForwardError, type ForwardOptions } from '../forwarder.js';
import type { InterfaceIp } from '../interfaces.js';
import type { TcpConn, TcpServer } from '../tcp-listener.js';

type Entry = ReadonlyArray<unknown>;

const journal = vi.hoisted(() => {
  const entries: Array<ReadonlyArray<unknown>> = [];
  return entries;
});

vi.mock('../../logger/logger.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof loggerModule>();
  const appLog =
    (level: string) =>
    async (message: string, context?: object): Promise<void> => {
      journal.push(['app', level, message, context ?? '<none>']);
    };
  return {
    ...actual,
    logInfo: appLog('info'),
    logWarning: appLog('warn'),
    logError: appLog('error'),
    logDebug: appLog('debug'),
  };
});

const JOB = 'job-pin';

function observe(): Entry[] {
  return journal.splice(0, journal.length);
}

function hex(buffer: Buffer): string {
  return buffer.toString('hex');
}

function encodeName(name: string): Buffer {
  const parts: Buffer[] = [];
  for (const label of name.split('.')) {
    parts.push(Buffer.from([label.length]), Buffer.from(label, 'ascii'));
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

interface HeaderInit {
  id?: number;
  flags?: number;
  qdcount?: number;
}

function header(init: HeaderInit = {}): Buffer {
  const out = Buffer.alloc(12);
  out.writeUInt16BE(init.id ?? 0xbeef, 0);
  out.writeUInt16BE(init.flags ?? 0x0100, 2);
  out.writeUInt16BE(init.qdcount ?? 1, 4);
  return out;
}

function tail(qtype: number, qclass: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt16BE(qtype, 0);
  out.writeUInt16BE(qclass, 2);
  return out;
}

function query(name: string, init: HeaderInit & { qtype?: number; qclass?: number } = {}): Buffer {
  return Buffer.concat([header(init), encodeName(name), tail(init.qtype ?? 1, init.qclass ?? 1)]);
}

function upstreamAnswer(q: Buffer, ttl: number, flags = 0x8180): Buffer {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(q.readUInt16BE(0), 0);
  head.writeUInt16BE(flags, 2);
  head.writeUInt16BE(1, 4);
  head.writeUInt16BE(1, 6);
  const answer = Buffer.alloc(16);
  answer.writeUInt16BE(0xc00c, 0);
  answer.writeUInt16BE(1, 2);
  answer.writeUInt16BE(1, 4);
  answer.writeUInt32BE(ttl, 6);
  answer.writeUInt16BE(4, 10);
  answer.set([93, 184, 216, 34], 12);
  return Buffer.concat([head, q.subarray(12), answer]);
}

function frame(message: Buffer): Buffer {
  const prefix = Buffer.alloc(2);
  prefix.writeUInt16BE(message.length, 0);
  return Buffer.concat([prefix, message]);
}

function sticky<T>(values: T[]): () => T {
  return () => {
    const next = values.length > 1 ? values.shift() : values[0];
    if (next === undefined) throw new Error('empty script');
    return next;
  };
}

function testLogger(): ResolveDeps['logger'] {
  return {
    info: (message, context) => {
      journal.push(['log', 'info', message, context]);
    },
    warn: (message, context) => {
      journal.push(['log', 'warn', message, context]);
    },
    error: (message, context) => {
      journal.push(['log', 'error', message, context]);
    },
  };
}

type Upstream = (q: Buffer, opts: ForwardOptions) => Buffer;

function forwarder(label: string, script: Upstream[], fallback: Upstream): ResolveDeps['forward'] {
  return async (q, opts) => {
    journal.push([label, hex(q), [...(opts.upstreams ?? [])], opts.timeoutMs ?? null, { ...opts.affinity }]);
    const next = script.shift() ?? fallback;
    return next(q, opts);
  };
}

const answer3600: Upstream = (q) => upstreamAnswer(q, 3600);

function resolveDeps(over: Partial<ResolveDeps> = {}): ResolveDeps {
  return {
    owned: buildOwnedNames('zctrl-1'),
    authoritativeSuffix: '.lan',
    ttlSeconds: 45,
    upstreams: ['192.0.2.53'],
    timeoutMs: 500,
    forward: forwarder('forward', [], answer3600),
    affinity: { udp: -1, tcp: -1 },
    logger: testLogger(),
    jobId: JOB,
    recordsLookup: null,
    ...over,
  };
}

const RECORDS: DnsRecordsAtomValue = {
  domains: [
    {
      name: 'zone.test',
      type: 'FORWARD',
      records: [
        { name: 'multi', type: 'A', value: '10.1.0.1', ttl: 300 },
        { name: 'multi', type: 'A', value: '10.1.0.2', ttl: 120 },
        { name: 'plain', type: 'A', value: '10.1.0.3', ttl: null },
        { name: 'mixed', type: 'A', value: '10.1.0.4', ttl: 90 },
        { name: 'mixed', type: 'A', value: '10.1.0.5', ttl: null },
        { name: 'six', type: 'AAAA', value: '2001:db8::1', ttl: 200 },
      ],
    },
    {
      name: '0.1.10.in-addr.arpa',
      type: 'REVERSE',
      records: [{ name: '1', type: 'PTR', value: 'multi.zone.test', ttl: null }],
    },
    { name: 'lan', type: 'FORWARD', records: [{ name: 'brokkr', type: 'A', value: '10.2.0.1', ttl: 30 }] },
  ],
};

function recordsDeps(over: Partial<ResolveDeps> = {}): ResolveDeps {
  return resolveDeps({
    recordsLookup: new DnsRecordsLookup(RECORDS),
    recordsDomains: new Set(['zone.test', '0.1.10.in-addr.arpa', 'lan']),
    ...over,
  });
}

interface Outcome {
  result?: string | null;
  rejected?: string;
  journal: Entry[];
}

async function run(q: Buffer, deps: ResolveDeps, source?: string, listenIp = '10.0.0.1'): Promise<Outcome> {
  try {
    const out = await resolveQuery(q, listenIp, deps, source);
    return { result: out === null ? null : hex(out), journal: observe() };
  } catch (error) {
    const name = error instanceof Error ? error.constructor.name : typeof error;
    return { rejected: `${name}: ${getErrorMessage(error)}`, journal: observe() };
  }
}

type BindMode = 'ok' | 'fail' | 'defer';

interface NetPlan {
  udpBind: (ip: string) => BindMode;
  tcpListen: (ip: string) => BindMode;
  deferred: Array<() => void>;
  closeThrows: boolean;
  sendError: Error | null;
}

class ListenerSet<A extends unknown[]> {
  private readonly entries: Array<{ listener: (...args: A) => void; once: boolean }> = [];

  add(listener: (...args: A) => void, once = false): void {
    this.entries.push({ listener, once });
  }

  remove(listener: (...args: A) => void): void {
    const index = this.entries.findIndex((entry) => entry.listener === listener);
    if (index >= 0) this.entries.splice(index, 1);
  }

  fire(...args: A): void {
    for (const entry of [...this.entries]) {
      if (entry.once) this.remove(entry.listener);
      entry.listener(...args);
    }
  }
}

class FakeUdp {
  boundAddress = '';
  private readonly messageListeners = new ListenerSet<[Buffer, dgram.RemoteInfo]>();
  private readonly errorListeners = new ListenerSet<[Error]>();

  constructor(
    readonly id: string,
    private readonly plan: NetPlan,
  ) {}

  on(...args: ['message', (msg: Buffer, rinfo: dgram.RemoteInfo) => void] | ['error', (err: Error) => void]): this {
    journal.push([this.id, 'on', args[0]]);
    if (args[0] === 'message') this.messageListeners.add(args[1]);
    else this.errorListeners.add(args[1]);
    return this;
  }

  once(event: 'error', listener: (err: Error) => void): this {
    journal.push([this.id, 'once', event]);
    this.errorListeners.add(listener, true);
    return this;
  }

  removeListener(event: 'error', listener: (err: Error) => void): this {
    journal.push([this.id, 'removeListener', event]);
    this.errorListeners.remove(listener);
    return this;
  }

  emitMessage(msg: Buffer, from: dgram.RemoteInfo): void {
    this.messageListeners.fire(msg, from);
  }

  emitError(error: Error): void {
    this.errorListeners.fire(error);
  }

  bind(port: number, address: string, callback: () => void): void {
    journal.push([this.id, 'bind', port, address]);
    this.boundAddress = address;
    const mode = this.plan.udpBind(address);
    if (mode === 'ok') callback();
    else if (mode === 'fail') this.emitError(new Error('EADDRINUSE'));
    else this.plan.deferred.push(callback);
  }

  send(message: Buffer, port: number, address: string, callback: (error: Error | null) => void): void {
    journal.push([this.id, 'send', hex(message), port, address]);
    callback(this.plan.sendError);
  }

  close(): void {
    journal.push([this.id, 'close']);
    if (this.plan.closeThrows) throw new Error('already closed');
  }
}

class FakeTcpServer implements TcpServer {
  boundAddress = '';
  private readonly connectionListeners = new ListenerSet<[TcpConn]>();
  private readonly errorListeners = new ListenerSet<[Error]>();

  constructor(
    readonly id: string,
    private readonly plan: NetPlan,
  ) {}

  on(...args: ['connection', (conn: TcpConn) => void] | ['error', (err: Error) => void]): this {
    journal.push([this.id, 'on', args[0]]);
    if (args[0] === 'connection') this.connectionListeners.add(args[1]);
    else this.errorListeners.add(args[1]);
    return this;
  }

  emitConnection(conn: TcpConn): void {
    this.connectionListeners.fire(conn);
  }

  emitError(error: Error): void {
    this.errorListeners.fire(error);
  }

  listen(port: number, host: string, backlog: number, callback: () => void): this {
    journal.push([this.id, 'listen', port, host, backlog]);
    this.boundAddress = host;
    const mode = this.plan.tcpListen(host);
    if (mode === 'ok') callback();
    else if (mode === 'fail') this.emitError(new Error('EADDRINUSE'));
    else this.plan.deferred.push(callback);
    return this;
  }

  close(): this {
    journal.push([this.id, 'close']);
    if (this.plan.closeThrows) throw new Error('already closed');
    return this;
  }
}

type ConnVoidEvent = 'end' | 'close' | 'timeout';

class FakeConn implements TcpConn {
  private readonly dataListeners = new ListenerSet<[Buffer]>();
  private readonly errorListeners = new ListenerSet<[Error]>();
  private readonly voidListeners: Record<ConnVoidEvent, ListenerSet<[]>> = {
    end: new ListenerSet<[]>(),
    close: new ListenerSet<[]>(),
    timeout: new ListenerSet<[]>(),
  };

  constructor(
    readonly id: string,
    readonly remoteAddress?: string,
    readonly localAddress?: string,
  ) {}

  on(...args: ['data', (chunk: Buffer) => void] | ['error', (err: Error) => void] | [ConnVoidEvent, () => void]): this {
    journal.push([this.id, 'on', args[0]]);
    if (args[0] === 'data') this.dataListeners.add(args[1]);
    else if (args[0] === 'error') this.errorListeners.add(args[1]);
    else this.voidListeners[args[0]].add(args[1]);
    return this;
  }

  emitData(chunk: Buffer): void {
    this.dataListeners.fire(chunk);
  }

  emitClose(): void {
    this.voidListeners.close.fire();
  }

  write(buffer: Buffer): boolean {
    journal.push([this.id, 'write', hex(buffer)]);
    return true;
  }

  destroy(): this {
    journal.push([this.id, 'destroy']);
    return this;
  }

  setTimeout(ms: number): this {
    journal.push([this.id, 'setTimeout', ms]);
    return this;
  }
}

function isUdpSocket(value: object): value is dgram.Socket {
  return ['on', 'once', 'removeListener', 'bind', 'send', 'close'].every(
    (key) => typeof Reflect.get(value, key) === 'function',
  );
}

function udpSocketOf(fake: FakeUdp): dgram.Socket {
  if (!isUdpSocket(fake)) throw new Error('incomplete UDP fake');
  return fake;
}

function rinfo(address: string, port: number): dgram.RemoteInfo {
  return { address, family: 'IPv4', port, size: 0 };
}

function dnsConfig(over: Partial<DnsConfig> = {}): DnsConfig {
  return {
    enabled: true,
    ttlSeconds: 45,
    upstreamResolvers: ['192.0.2.53'],
    upstreamTimeoutMs: 500,
    pollMs: 1000,
    hostname: 'zctrl-1',
    ownedDomain: 'lan',
    hostnames: ['zctrl-1', 'Pxe_Host.example'],
    cacheSize: 0,
    tcpMaxConnections: 2,
    tcpMaxQueriesPerConn: 3,
    tcpIdleTimeoutMs: 5000,
    tcpMaxMessageBytes: 4096,
    maxTtlSeconds: 0,
    maxCacheTtlSeconds: 0,
    minCacheTtlSeconds: 0,
    negTtlSeconds: 0,
    ...over,
  };
}

function atom(over: Partial<DnsConfigAtomValue> = {}): DnsConfigAtomValue {
  return {
    enabled: true,
    upstreamResolvers: ['192.0.2.53'],
    ttlSeconds: 45,
    cacheSize: 0,
    ownedDomain: 'lan',
    hostnames: ['zctrl-1', 'Pxe_Host.example'],
    upstreamTimeoutMs: 500,
    pollMs: 1000,
    tcpMaxConnections: 2,
    tcpMaxQueriesPerConn: 3,
    tcpIdleTimeoutMs: 5000,
    tcpMaxMessageBytes: 4096,
    ...over,
  };
}

function zoneOk(value: DnsConfigAtomValue): DnsZoneConfigReadResult {
  return { ok: true, config: value };
}

function prefixOk(entries: Array<[string, DnsPrefixOverrideAtomValue]> = []): DnsPrefixOverrideReadResult {
  return { ok: true, overrides: new Map(entries) };
}

function scriptedReader(
  zone: Array<DnsZoneConfigReadResult | Error>,
  prefix: DnsPrefixOverrideReadResult[] = [prefixOk()],
): DnsConfigSource {
  const nextZone = sticky(zone);
  const nextPrefix = sticky(prefix);
  return {
    readZoneConfig: async (jobId) => {
      journal.push(['reader', 'zone', jobId ?? '<none>']);
      const next = nextZone();
      if (next instanceof Error) throw next;
      return next;
    },
    readPrefixOverrides: async (jobId) => {
      journal.push(['reader', 'prefix', jobId ?? '<none>']);
      return nextPrefix();
    },
  };
}

interface HarnessOptions {
  config?: DnsConfig;
  interfaces?: InterfaceIp[];
  udpBind?: (ip: string) => BindMode;
  tcpListen?: (ip: string) => BindMode;
  configReader?: DnsConfigSource;
  readRecords?: DnsServerDeps['readRecords'];
  servedCidrs?: string[];
  forwardScript?: Upstream[];
  forwardFallback?: Upstream;
  injectLogger?: boolean;
}

interface Harness {
  service: DnsServerService;
  plan: NetPlan;
  interfaces: InterfaceIp[];
  udp: FakeUdp[];
  tcp: FakeTcpServer[];
}

const ETH0: InterfaceIp = { interface: 'eth0', ip: '10.0.0.1' };
const ETH1: InterfaceIp = { interface: 'eth1', ip: '172.16.0.1' };

function harness(opts: HarnessOptions = {}): Harness {
  const plan: NetPlan = {
    udpBind: opts.udpBind ?? (() => 'ok'),
    tcpListen: opts.tcpListen ?? (() => 'ok'),
    deferred: [],
    closeThrows: false,
    sendError: null,
  };
  const interfaces = opts.interfaces ?? [ETH0, ETH1];
  const udp: FakeUdp[] = [];
  const tcp: FakeTcpServer[] = [];
  const service = new DnsServerService({
    config: opts.config ?? dnsConfig(),
    listInterfaces: () => {
      journal.push(['listInterfaces', interfaces.map((i) => i.ip)]);
      return [...interfaces];
    },
    listServedCidrs: () => opts.servedCidrs ?? [],
    forward: forwarder('forward', [], answer3600),
    forwardTcp: forwarder('forwardTcp', opts.forwardScript ?? [], opts.forwardFallback ?? answer3600),
    createSocket: () => {
      const fake = new FakeUdp(`udp${udp.length + 1}`, plan);
      udp.push(fake);
      journal.push(['createSocket', fake.id]);
      return udpSocketOf(fake);
    },
    createTcpServer: () => {
      const fake = new FakeTcpServer(`tcp${tcp.length + 1}`, plan);
      tcp.push(fake);
      journal.push(['createTcpServer', fake.id]);
      return fake;
    },
    logger: opts.injectLogger === false ? undefined : testLogger(),
    configReader: opts.configReader,
    readRecords: opts.readRecords,
    onPrefixOverrides: (overrides) => {
      journal.push(['onPrefixOverrides', [...overrides.keys()]]);
    },
    onStop: () => {
      journal.push(['onStop']);
    },
  });
  return { service, plan, interfaces, udp, tcp };
}

function latest<T extends { boundAddress: string }>(fakes: T[], ip: string): T {
  const found = fakes.filter((f) => f.boundAddress === ip).pop();
  if (found === undefined) throw new Error(`no fake bound on ${ip}`);
  return found;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

async function tick(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

function tallyKey(entry: Entry): string {
  const [head, second, third] = entry;
  if (head === 'log' || head === 'app') return `${String(head)} ${String(second)} ${String(third)}`;
  const kind = String(head).replace(/\d+$/, '');
  if (typeof second === 'string' && /^[a-zA-Z]+$/.test(second)) return `${kind} ${second}`;
  return kind;
}

function tally(entries: Entry[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of entries) {
    const key = tallyKey(entry);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

beforeEach(() => {
  journal.length = 0;
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('exported surface', () => {
  it('keeps the runtime exports, the boot label and the toDnsLabel re-export', () => {
    const observed = {
      exports: Object.keys(dnsServer).sort(),
      bootLabel: BOOT_HOST_LABEL,
      labels: ['Foo_Bar.example.com', 'brokkr', '', 'UPPER', 'a_b_c'].map((h) => toDnsLabel(h)),
      name: new DnsServerService({ config: dnsConfig(), logger: testLogger() }).name,
    };
    expect(observed).toStrictEqual({
      exports: [
        'BOOT_HOST_LABEL',
        'DnsServerService',
        'buildOwnedNames',
        'isPrivateIpv4',
        'resolveQuery',
        'toDnsLabel',
      ],
      bootLabel: 'brokkr',
      labels: ['foo-bar', 'brokkr', '', 'upper', 'a-b-c'],
      name: 'dns_server',
    });
  });

  it('classifies private IPv4 addresses', () => {
    const inputs = [
      '10.0.0.0',
      '10.255.255.255',
      '9.255.255.255',
      '11.0.0.0',
      '172.15.255.255',
      '172.16.0.0',
      '172.31.255.255',
      '172.32.0.0',
      '192.168.0.0',
      '192.168.255.255',
      '192.167.255.255',
      '192.169.0.0',
      '127.0.0.1',
      '127.255.255.255',
      '128.0.0.0',
      '100.64.0.1',
      '169.254.1.1',
      '203.0.113.9',
      '',
      'not-an-ip',
      '10.0.0',
      '10.0.0.1.5',
      '256.0.0.1',
      ' 10.0.0.1',
      '010.0.0.1',
      '::1',
      '::ffff:10.0.0.1',
    ];
    const observed = inputs.map((ip) => [ip, isPrivateIpv4(ip)]);
    expect(observed).toStrictEqual([
      ['10.0.0.0', true],
      ['10.255.255.255', true],
      ['9.255.255.255', false],
      ['11.0.0.0', false],
      ['172.15.255.255', false],
      ['172.16.0.0', true],
      ['172.31.255.255', true],
      ['172.32.0.0', false],
      ['192.168.0.0', true],
      ['192.168.255.255', true],
      ['192.167.255.255', false],
      ['192.169.0.0', false],
      ['127.0.0.1', true],
      ['127.255.255.255', true],
      ['128.0.0.0', false],
      ['100.64.0.1', false],
      ['169.254.1.1', false],
      ['203.0.113.9', false],
      ['', false],
      ['not-an-ip', false],
      ['10.0.0', false],
      ['10.0.0.1.5', false],
      ['256.0.0.1', false],
      [' 10.0.0.1', false],
      ['010.0.0.1', false],
      ['::1', false],
      ['::ffff:10.0.0.1', false],
    ]);
  });

  it('builds owned names', () => {
    const observed = [
      [...buildOwnedNames('zctrl-1')],
      [...buildOwnedNames('brokkr')],
      [...buildOwnedNames('Brokkr.example')],
      [...buildOwnedNames('Host_Name.example.com', 'corp')],
      [...buildOwnedNames('zctrl-1', '')],
      [...buildOwnedNames('', 'lan')],
      [...buildOwnedNames('zctrl-1', 'lan', ['ZCTRL-1.other', 'pxe_a', '', 'brokkr', 'pxe-a', 'b.c'])],
      [...buildOwnedNames('zctrl-1', 'sub.zone', ['x'])],
    ];
    expect(observed).toStrictEqual([
      ['brokkr.lan', 'zctrl-1.lan'],
      ['brokkr.lan'],
      ['brokkr.lan'],
      ['brokkr.corp', 'host-name.corp'],
      ['brokkr.lan', 'zctrl-1.lan'],
      ['brokkr.lan'],
      ['brokkr.lan', 'zctrl-1.lan', 'pxe-a.lan', 'b.lan'],
      ['brokkr.sub.zone', 'zctrl-1.sub.zone', 'x.sub.zone'],
    ]);
  });
});

describe('resolveQuery local answers', () => {
  it('answers an owned name with the listen IP for A', async () => {
    const observed = await run(query('brokkr.lan'), resolveDeps(), '10.0.0.9');
    expect(observed).toStrictEqual({
      result: 'beef858000010001000000000662726f6b6b72036c616e0000010001c00c000100010000002d00040a000001',
      journal: [],
    });
  });

  it('answers an owned name with mixed case and no RD flag', async () => {
    const observed = await run(query('ZCTRL-1.LAN', { flags: 0, id: 7 }), resolveDeps(), '10.0.0.9', '172.16.0.1');
    expect(observed).toStrictEqual({
      result: '000784800001000100000000075a4354524c2d31034c414e0000010001c00c000100010000002d0004ac100001',
      journal: [],
    });
  });

  it('answers an owned name with empty NOERROR for non-A', async () => {
    const observed = await run(query('brokkr.lan', { qtype: 28 }), resolveDeps(), '10.0.0.9');
    expect(observed).toStrictEqual({ result: 'beef858000010000000000000662726f6b6b72036c616e00001c0001', journal: [] });
  });

  it('answers NXDOMAIN under the authoritative suffix', async () => {
    const observed = await run(query('nope.lan'), resolveDeps(), '10.0.0.9');
    expect(observed).toStrictEqual({ result: 'beef85830001000000000000046e6f7065036c616e0000010001', journal: [] });
  });

  it('throws when the listen IP cannot be packed into an A answer', async () => {
    const observed = await run(query('brokkr.lan'), resolveDeps(), '10.0.0.9', 'not-an-ip');
    expect(observed).toStrictEqual({ rejected: 'DnsParseError: invalid IPv4 address: not-an-ip', journal: [] });
  });

  it('answers A records with the minimum TTL', async () => {
    const observed = await run(query('multi.zone.test'), recordsDeps(), '10.0.0.9');
    expect(observed).toStrictEqual({
      result:
        'beef85800001000200000000056d756c7469047a6f6e6504746573740000010001c00c000100010000007800040a010001c00c000100010000007800040a010002',
      journal: [],
    });
  });

  it('answers A records with the default TTL when a record has none', async () => {
    const observed = [
      await run(query('plain.zone.test'), recordsDeps(), '10.0.0.9'),
      await run(query('mixed.zone.test'), recordsDeps(), '10.0.0.9'),
    ];
    expect(observed).toStrictEqual([
      {
        result: 'beef8580000100010000000005706c61696e047a6f6e6504746573740000010001c00c000100010000002d00040a010003',
        journal: [],
      },
      {
        result:
          'beef85800001000200000000056d69786564047a6f6e6504746573740000010001c00c000100010000002d00040a010004c00c000100010000002d00040a010005',
        journal: [],
      },
    ]);
  });

  it('answers AAAA and PTR records', async () => {
    const observed = [
      await run(query('six.zone.test', { qtype: 28 }), recordsDeps(), '10.0.0.9'),
      await run(query('1.0.1.10.in-addr.arpa', { qtype: 12 }), recordsDeps(), '10.0.0.9'),
    ];
    expect(observed).toStrictEqual([
      {
        result:
          'beef8580000100010000000003736978047a6f6e65047465737400001c0001c00c001c0001000000c8001020010db8000000000000000000000001',
        journal: [],
      },
      {
        result:
          'beef8580000100010000000001310130013102313007696e2d61646472046172706100000c0001c00c000c00010000002d0011056d756c7469047a6f6e65047465737400',
        journal: [],
      },
    ]);
  });

  it('answers empty NOERROR for another type of a known record name', async () => {
    const observed = [
      await run(query('multi.zone.test', { qtype: 16 }), recordsDeps(), '10.0.0.9'),
      await run(query('multi.zone.test', { qtype: 28 }), recordsDeps(), '10.0.0.9'),
      await run(query('six.zone.test', { qtype: 1 }), recordsDeps(), '10.0.0.9'),
    ];
    expect(observed).toStrictEqual([
      { result: 'beef85800001000000000000056d756c7469047a6f6e6504746573740000100001', journal: [] },
      { result: 'beef85800001000000000000056d756c7469047a6f6e65047465737400001c0001', journal: [] },
      { result: 'beef8580000100000000000003736978047a6f6e6504746573740000010001', journal: [] },
    ]);
  });

  it('answers NXDOMAIN under a records domain with no records', async () => {
    const observed = [
      await run(query('missing.zone.test'), recordsDeps(), '10.0.0.9'),
      await run(query('zone.test'), recordsDeps(), '10.0.0.9'),
      await run(query('2.0.1.10.in-addr.arpa', { qtype: 12 }), recordsDeps(), '10.0.0.9'),
    ];
    expect(observed).toStrictEqual([
      { result: 'beef85830001000000000000076d697373696e67047a6f6e6504746573740000010001', journal: [] },
      { result: 'beef85830001000000000000047a6f6e6504746573740000010001', journal: [] },
      { result: 'beef8583000100000000000001320130013102313007696e2d61646472046172706100000c0001', journal: [] },
    ]);
  });

  it('prefers records over owned names and answers owned names in a records domain', async () => {
    const observed = [
      await run(query('brokkr.lan'), recordsDeps(), '10.0.0.9'),
      await run(query('zctrl-1.lan'), recordsDeps(), '10.0.0.9'),
      await run(query('zctrl-1.lan', { qtype: 28 }), recordsDeps(), '10.0.0.9'),
      await run(query('other.lan'), recordsDeps(), '10.0.0.9'),
    ];
    expect(observed).toStrictEqual([
      {
        result: 'beef858000010001000000000662726f6b6b72036c616e0000010001c00c000100010000001e00040a020001',
        journal: [],
      },
      {
        result: 'beef85800001000100000000077a6374726c2d31036c616e0000010001c00c000100010000002d00040a000001',
        journal: [],
      },
      { result: 'beef85800001000000000000077a6374726c2d31036c616e00001c0001', journal: [] },
      { result: 'beef85830001000000000000056f74686572036c616e0000010001', journal: [] },
    ]);
  });

  it('ignores records domains when recordsDomains is unset', async () => {
    const observed = await run(
      query('missing.zone.test'),
      resolveDeps({ recordsLookup: new DnsRecordsLookup(RECORDS) }),
      '10.0.0.9',
    );
    expect(observed).toStrictEqual({
      result: 'beef81800001000100000000076d697373696e67047a6f6e6504746573740000010001c00c0001000100000e1000045db8d822',
      journal: [
        [
          'forward',
          'beef01000001000000000000076d697373696e67047a6f6e6504746573740000010001',
          ['192.0.2.53'],
          500,
          { udp: -1, tcp: -1 },
        ],
      ],
    });
  });

  it('does not answer or cache a non-IN class locally', async () => {
    const cache = new DnsCache({ capacity: 10, nowMs: () => 1_000_000 });
    const deps = recordsDeps({ cache });
    const observed = [
      await run(query('brokkr.lan', { qclass: 3 }), deps, '10.0.0.9'),
      await run(query('brokkr.lan', { qclass: 3, id: 2 }), deps, '10.0.0.9'),
      cache.size,
    ];
    expect(observed).toStrictEqual([
      {
        result: 'beef818000010001000000000662726f6b6b72036c616e0000010003c00c0001000100000e1000045db8d822',
        journal: [
          [
            'forward',
            'beef010000010000000000000662726f6b6b72036c616e0000010003',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      {
        result: '0002818000010001000000000662726f6b6b72036c616e0000010003c00c0001000100000e1000045db8d822',
        journal: [
          [
            'forward',
            '0002010000010000000000000662726f6b6b72036c616e0000010003',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      0,
    ]);
  });
});

describe('resolveQuery recursion restriction', () => {
  it('forwards for a private source', async () => {
    const observed = await run(query('example.com'), resolveDeps(), '192.168.1.5');
    expect(observed).toStrictEqual({
      result: 'beef81800001000100000000076578616d706c6503636f6d0000010001c00c0001000100000e1000045db8d822',
      journal: [
        [
          'forward',
          'beef01000001000000000000076578616d706c6503636f6d0000010001',
          ['192.0.2.53'],
          500,
          { udp: -1, tcp: -1 },
        ],
      ],
    });
  });

  it('forwards for a public source inside a served CIDR', async () => {
    const observed = await run(
      query('example.com'),
      resolveDeps({ servedCidrs: () => ['192.0.2.0/24', '198.51.100.0/24'] }),
      '198.51.100.7',
    );
    expect(observed).toStrictEqual({
      result: 'beef81800001000100000000076578616d706c6503636f6d0000010001c00c0001000100000e1000045db8d822',
      journal: [
        [
          'forward',
          'beef01000001000000000000076578616d706c6503636f6d0000010001',
          ['192.0.2.53'],
          500,
          { udp: -1, tcp: -1 },
        ],
      ],
    });
  });

  it('drops recursion for a public source outside every served CIDR', async () => {
    const observed = [
      await run(query('example.com'), resolveDeps({ servedCidrs: () => ['192.0.2.0/24'] }), '203.0.113.9'),
      await run(query('example.com'), resolveDeps(), '203.0.113.9'),
      await run(query('example.com'), resolveDeps({ servedCidrs: () => [] }), '203.0.113.9'),
    ];
    expect(observed).toStrictEqual([
      {
        result: null,
        journal: [
          [
            'log',
            'warn',
            'DNS dropping query from non-device-network source 203.0.113.9',
            { jobId: 'job-pin' },
          ],
        ],
      },
      {
        result: null,
        journal: [
          [
            'log',
            'warn',
            'DNS dropping query from non-device-network source 203.0.113.9',
            { jobId: 'job-pin' },
          ],
        ],
      },
      {
        result: null,
        journal: [
          [
            'log',
            'warn',
            'DNS dropping query from non-device-network source 203.0.113.9',
            { jobId: 'job-pin' },
          ],
        ],
      },
    ]);
  });

  it('drops local names, lease records and owned names for a source outside the device networks', async () => {
    const dropped = (_qname: string, source: string): Outcome => ({
      result: null,
      journal: [['log', 'warn', `DNS dropping query from non-device-network source ${source}`, { jobId: 'job-pin' }]],
    });
    const observed = [
      await run(query('brokkr.lan'), resolveDeps(), '203.0.113.9'),
      await run(query('nope.lan'), resolveDeps(), '203.0.113.9'),
      await run(query('1.0.1.10.in-addr.arpa', { qtype: 12 }), recordsDeps(), '203.0.113.7'),
      await run(query('plain.zone.test'), recordsDeps(), '203.0.113.7'),
      await run(query('brokkr.lan'), recordsDeps(), '203.0.113.7'),
    ];
    expect(observed).toStrictEqual([
      dropped('brokkr.lan', '203.0.113.9'),
      dropped('nope.lan', '203.0.113.9'),
      dropped('1.0.1.10.in-addr.arpa', '203.0.113.7'),
      dropped('plain.zone.test', '203.0.113.7'),
      dropped('brokkr.lan', '203.0.113.7'),
    ]);
  });

  it('drops a non-zero opcode and a malformed query from a source outside the device networks', async () => {
    const dropped = (source: string): Outcome => ({
      result: null,
      journal: [['log', 'warn', `DNS dropping query from non-device-network source ${source}`, { jobId: 'job-pin' }]],
    });
    const observed = [
      await run(query('example.com', { flags: 2 << 11 }), resolveDeps(), '203.0.113.9'),
      await run(header({ flags: 4 << 11, qdcount: 0 }), resolveDeps(), '203.0.113.9'),
    ];
    expect(observed).toStrictEqual([dropped('203.0.113.9'), dropped('203.0.113.9')]);
  });

  it('answers lease records and owned names for private and served sources', async () => {
    const servedDeps = recordsDeps({ servedCidrs: () => ['198.51.100.0/24'] });
    const observed = [
      await run(query('1.0.1.10.in-addr.arpa', { qtype: 12 }), recordsDeps(), '10.4.5.6'),
      await run(query('plain.zone.test'), recordsDeps(), '10.4.5.6'),
      await run(query('brokkr.lan'), recordsDeps(), '10.4.5.6'),
      await run(query('1.0.1.10.in-addr.arpa', { qtype: 12 }), servedDeps, '198.51.100.7'),
      await run(query('plain.zone.test'), servedDeps, '198.51.100.7'),
      await run(query('brokkr.lan'), servedDeps, '198.51.100.7'),
    ];
    expect(observed.map((o) => [o.result === null, o.journal])).toStrictEqual(observed.map(() => [false, []]));
  });

  it('treats an empty source as non-private and an absent source as trusted', async () => {
    const observed = [
      await run(query('example.com'), resolveDeps({ servedCidrs: () => ['0.0.0.0/0'] }), ''),
      await run(query('example.com'), resolveDeps(), ''),
      await run(query('example.com'), resolveDeps(), undefined),
    ];
    expect(observed).toStrictEqual([
      {
        result: null,
        journal: [
          [
            'log',
            'warn',
            'DNS dropping query from non-device-network source ',
            { jobId: 'job-pin' },
          ],
        ],
      },
      {
        result: null,
        journal: [
          [
            'log',
            'warn',
            'DNS dropping query from non-device-network source ',
            { jobId: 'job-pin' },
          ],
        ],
      },
      {
        result: 'beef81800001000100000000076578616d706c6503636f6d0000010001c00c0001000100000e1000045db8d822',
        journal: [
          [
            'forward',
            'beef01000001000000000000076578616d706c6503636f6d0000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
    ]);
  });
});

describe('resolveQuery forwarding', () => {
  it('stores class IN answers and serves the cache with the new transaction id', async () => {
    const cache = new DnsCache({ capacity: 10, nowMs: () => 1_000_000 });
    const deps = resolveDeps({ cache });
    const observed = [
      await run(query('example.com', { id: 1 }), deps, '10.0.0.9'),
      await run(query('example.com', { id: 2 }), deps, '10.0.0.9'),
      await run(query('example.com', { id: 3, qtype: 28 }), deps, '10.0.0.9'),
      cache.size,
    ];
    expect(observed).toStrictEqual([
      {
        result: '000181800001000100000000076578616d706c6503636f6d0000010001c00c0001000100000e1000045db8d822',
        journal: [
          [
            'forward',
            '000101000001000000000000076578616d706c6503636f6d0000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      {
        result: '000281800001000100000000076578616d706c6503636f6d0000010001c00c0001000100000e1000045db8d822',
        journal: [],
      },
      {
        result: '000381800001000100000000076578616d706c6503636f6d00001c0001c00c0001000100000e1000045db8d822',
        journal: [
          [
            'forward',
            '000301000001000000000000076578616d706c6503636f6d00001c0001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      2,
    ]);
  });

  it('forwards upstream over TCP first and over UDP only when TCP fails', async () => {
    const truncated: Upstream = (q) => upstreamAnswer(q, 3600, 0x8380);
    const tcpOk = forwarder('forwardTcp', [], (q) => upstreamAnswer(q, 120));
    const tcpForwardError = (): ResolveDeps['forward'] =>
      forwarder('forwardTcp', [], () => {
        throw new ForwardError('all upstreams failed');
      });
    const tcpOtherError = forwarder('forwardTcp', [], () => {
      throw new TypeError('socket exploded');
    });
    const udp = (): ResolveDeps['forward'] => forwarder('forward', [], truncated);
    const udpFails = forwarder('forward', [], () => {
      throw new ForwardError('timeout after 500ms');
    });
    const observed = [
      await run(query('big.example'), resolveDeps({ forward: udp(), forwardTcp: tcpOk }), '10.0.0.9'),
      await run(query('big.example'), resolveDeps({ forward: udp(), forwardTcp: tcpForwardError() }), '10.0.0.9'),
      await run(query('big.example'), resolveDeps({ forward: udp(), forwardTcp: tcpOtherError }), '10.0.0.9'),
      await run(query('big.example'), resolveDeps({ forward: udp() }), '10.0.0.9'),
      await run(
        query('big.example'),
        resolveDeps({
          forward: forwarder('forward', [], () => Buffer.from([0, 1, 0x83])),
          forwardTcp: tcpForwardError(),
        }),
        '10.0.0.9',
      ),
      await run(query('big.example'), resolveDeps({ forward: udpFails, forwardTcp: tcpForwardError() }), '10.0.0.9'),
    ];
    expect(observed).toStrictEqual([
      {
        result: 'beef8180000100010000000003626967076578616d706c650000010001c00c000100010000007800045db8d822',
        journal: [
          [
            'forwardTcp',
            'beef0100000100000000000003626967076578616d706c650000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      {
        result: 'beef8380000100010000000003626967076578616d706c650000010001c00c0001000100000e1000045db8d822',
        journal: [
          [
            'forwardTcp',
            'beef0100000100000000000003626967076578616d706c650000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
          [
            'log',
            'warn',
            'DNS upstream TCP failed for big.example, falling back to UDP: all upstreams failed',
            { jobId: 'job-pin' },
          ],
          [
            'forward',
            'beef0100000100000000000003626967076578616d706c650000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      {
        rejected: 'TypeError: socket exploded',
        journal: [
          [
            'forwardTcp',
            'beef0100000100000000000003626967076578616d706c650000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      {
        result: 'beef8380000100010000000003626967076578616d706c650000010001c00c0001000100000e1000045db8d822',
        journal: [
          [
            'forward',
            'beef0100000100000000000003626967076578616d706c650000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      {
        result: '000183',
        journal: [
          [
            'forwardTcp',
            'beef0100000100000000000003626967076578616d706c650000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
          [
            'log',
            'warn',
            'DNS upstream TCP failed for big.example, falling back to UDP: all upstreams failed',
            { jobId: 'job-pin' },
          ],
          [
            'forward',
            'beef0100000100000000000003626967076578616d706c650000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      {
        result: 'beef8182000100000000000003626967076578616d706c650000010001',
        journal: [
          [
            'forwardTcp',
            'beef0100000100000000000003626967076578616d706c650000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
          [
            'log',
            'warn',
            'DNS upstream TCP failed for big.example, falling back to UDP: all upstreams failed',
            { jobId: 'job-pin' },
          ],
          [
            'forward',
            'beef0100000100000000000003626967076578616d706c650000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
          ['log', 'warn', 'DNS upstream failed for big.example: timeout after 500ms', { jobId: 'job-pin' }],
        ],
      },
    ]);
  });

  it('does not cache a truncated answer returned by the UDP fallback', async () => {
    const cache = new DnsCache({ capacity: 10, nowMs: () => 1_000_000 });
    const deps = resolveDeps({
      cache,
      forward: forwarder('forward', [], (q) => upstreamAnswer(q, 3600, 0x8380)),
      forwardTcp: forwarder('forwardTcp', [], () => {
        throw new ForwardError('tcp down');
      }),
    });
    const observed = [await run(query('big.example'), deps, '10.0.0.9'), cache.size];
    expect(observed).toStrictEqual([
      {
        result: 'beef8380000100010000000003626967076578616d706c650000010001c00c0001000100000e1000045db8d822',
        journal: [
          [
            'forwardTcp',
            'beef0100000100000000000003626967076578616d706c650000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
          ['log', 'warn', 'DNS upstream TCP failed for big.example, falling back to UDP: tcp down', { jobId: 'job-pin' }],
          [
            'forward',
            'beef0100000100000000000003626967076578616d706c650000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      0,
    ]);
  });

  it('does not cache an answer returned by the UDP fallback', async () => {
    const cache = new DnsCache({ capacity: 10, nowMs: () => 1_000_000 });
    const udpQueries: number[] = [];
    const deps = resolveDeps({
      cache,
      forward: forwarder('forward', [], (q) => {
        udpQueries.push(q.readUInt16BE(0));
        return upstreamAnswer(q, 3600);
      }),
      forwardTcp: forwarder('forwardTcp', [], () => {
        throw new ForwardError('tcp down');
      }),
    });
    await run(query('example.com', { id: 1 }), deps, '10.0.0.9');
    await run(query('example.com', { id: 2 }), deps, '10.0.0.9');
    expect([cache.size, udpQueries]).toStrictEqual([0, [1, 2]]);
  });

  it('caches a TCP answer without contacting the UDP forwarder', async () => {
    const cache = new DnsCache({ capacity: 10, nowMs: () => 1_000_000 });
    const deps = resolveDeps({
      cache,
      forward: forwarder('forward', [], () => {
        throw new RangeError('udp must not be used');
      }),
      forwardTcp: forwarder('forwardTcp', [], answer3600),
    });
    const observed = [
      await run(query('example.com', { id: 1 }), deps, '10.0.0.9'),
      await run(query('example.com', { id: 2 }), deps, '10.0.0.9'),
      cache.size,
    ];
    expect(observed).toStrictEqual([
      {
        result: '000181800001000100000000076578616d706c6503636f6d0000010001c00c0001000100000e1000045db8d822',
        journal: [
          [
            'forwardTcp',
            '000101000001000000000000076578616d706c6503636f6d0000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      {
        result: '000281800001000100000000076578616d706c6503636f6d0000010001c00c0001000100000e1000045db8d822',
        journal: [],
      },
      1,
    ]);
  });

  it('clamps answer TTLs only when maxTtlSeconds is set', async () => {
    const observed = [
      await run(query('example.com'), resolveDeps({ maxTtlSeconds: 300 }), '10.0.0.9'),
      await run(query('example.com'), resolveDeps({ maxTtlSeconds: 0 }), '10.0.0.9'),
      await run(query('example.com'), resolveDeps(), '10.0.0.9'),
      await run(
        query('example.com'),
        resolveDeps({ maxTtlSeconds: 300, forward: forwarder('forward', [], (q) => upstreamAnswer(q, 100)) }),
        '10.0.0.9',
      ),
    ];
    expect(observed).toStrictEqual([
      {
        result: 'beef81800001000100000000076578616d706c6503636f6d0000010001c00c000100010000012c00045db8d822',
        journal: [
          [
            'forward',
            'beef01000001000000000000076578616d706c6503636f6d0000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      {
        result: 'beef81800001000100000000076578616d706c6503636f6d0000010001c00c0001000100000e1000045db8d822',
        journal: [
          [
            'forward',
            'beef01000001000000000000076578616d706c6503636f6d0000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      {
        result: 'beef81800001000100000000076578616d706c6503636f6d0000010001c00c0001000100000e1000045db8d822',
        journal: [
          [
            'forward',
            'beef01000001000000000000076578616d706c6503636f6d0000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      {
        result: 'beef81800001000100000000076578616d706c6503636f6d0000010001c00c000100010000006400045db8d822',
        journal: [
          [
            'forward',
            'beef01000001000000000000076578616d706c6503636f6d0000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
    ]);
  });

  it('answers SERVFAIL on ForwardError and rethrows other errors', async () => {
    const observed = [
      await run(
        query('example.com'),
        resolveDeps({
          forward: forwarder('forward', [], () => {
            throw new ForwardError('timeout after 500ms');
          }),
        }),
        '10.0.0.9',
      ),
      await run(
        query('example.com', { flags: 0 }),
        resolveDeps({
          forward: forwarder('forward', [], () => {
            throw new ForwardError('no upstreams');
          }),
        }),
        '10.0.0.9',
      ),
      await run(
        query('example.com'),
        resolveDeps({
          forward: forwarder('forward', [], () => {
            throw new RangeError('bad offset');
          }),
        }),
        '10.0.0.9',
      ),
    ];
    expect(observed).toStrictEqual([
      {
        result: 'beef81820001000000000000076578616d706c6503636f6d0000010001',
        journal: [
          [
            'forward',
            'beef01000001000000000000076578616d706c6503636f6d0000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
          ['log', 'warn', 'DNS upstream failed for example.com: timeout after 500ms', { jobId: 'job-pin' }],
        ],
      },
      {
        result: 'beef80820001000000000000076578616d706c6503636f6d0000010001',
        journal: [
          [
            'forward',
            'beef00000001000000000000076578616d706c6503636f6d0000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
          ['log', 'warn', 'DNS upstream failed for example.com: no upstreams', { jobId: 'job-pin' }],
        ],
      },
      {
        rejected: 'RangeError: bad offset',
        journal: [
          [
            'forward',
            'beef01000001000000000000076578616d706c6503636f6d0000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
    ]);
  });
});

describe('resolveQuery malformed input', () => {
  it('rejects packets shorter than the header and header-only packets', async () => {
    const observed = [
      await run(Buffer.alloc(0), resolveDeps(), '10.0.0.9'),
      await run(header().subarray(0, 11), resolveDeps(), '10.0.0.9'),
      await run(header(), resolveDeps(), '10.0.0.9'),
    ];
    expect(observed).toStrictEqual([
      {
        result: null,
        journal: [['log', 'warn', 'DNS malformed query: packet shorter than DNS header', { jobId: 'job-pin' }]],
      },
      {
        result: null,
        journal: [['log', 'warn', 'DNS malformed query: packet shorter than DNS header', { jobId: 'job-pin' }]],
      },
      { result: null, journal: [['log', 'warn', 'DNS malformed query: truncated qname', { jobId: 'job-pin' }]] },
    ]);
  });

  it('rejects truncated questions', async () => {
    const observed = [
      await run(Buffer.concat([header(), Buffer.from([5, 0x61, 0x62])]), resolveDeps(), '10.0.0.9'),
      await run(Buffer.concat([header(), encodeName('example.com')]), resolveDeps(), '10.0.0.9'),
      await run(
        Buffer.concat([header(), encodeName('example.com'), Buffer.from([0, 1, 0])]),
        resolveDeps(),
        '10.0.0.9',
      ),
      await run(Buffer.concat([header(), Buffer.from([3, 0x61, 0x62, 0x63])]), resolveDeps(), '10.0.0.9'),
    ];
    expect(observed).toStrictEqual([
      {
        result: null,
        journal: [['log', 'warn', 'DNS malformed query: qname label runs past packet end', { jobId: 'job-pin' }]],
      },
      { result: null, journal: [['log', 'warn', 'DNS malformed query: truncated qtype/qclass', { jobId: 'job-pin' }]] },
      { result: null, journal: [['log', 'warn', 'DNS malformed query: truncated qtype/qclass', { jobId: 'job-pin' }]] },
      { result: null, journal: [['log', 'warn', 'DNS malformed query: truncated qname', { jobId: 'job-pin' }]] },
    ]);
  });

  it('rejects labels longer than 63 bytes and names longer than 255 bytes', async () => {
    const label64 = Buffer.concat([Buffer.from([64]), Buffer.alloc(64, 0x61), Buffer.from([0]), tail(1, 1)]);
    const label63 = `${'a'.repeat(63)}.example`;
    const name255 = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(61)].join('.');
    const name256 = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(62)].join('.');
    const name320 = ['a', 'b', 'c', 'd', 'e'].map((c) => c.repeat(63)).join('.');
    const observed = [
      await run(Buffer.concat([header(), label64]), resolveDeps(), '10.0.0.9'),
      await run(query(label63), resolveDeps(), '10.0.0.9'),
      await run(query(name255), resolveDeps(), '10.0.0.9'),
      await run(query(name256), resolveDeps(), '10.0.0.9'),
      await run(query(name320), resolveDeps(), '10.0.0.9'),
    ];
    expect(observed).toStrictEqual([
      {
        result: null,
        journal: [
          ['log', 'warn', 'DNS malformed query: compression pointer in question section', { jobId: 'job-pin' }],
        ],
      },
      {
        result:
          'beef818000010001000000003f616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161076578616d706c650000010001c00c0001000100000e1000045db8d822',
        journal: [
          [
            'forward',
            'beef010000010000000000003f616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161076578616d706c650000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      {
        result:
          'beef818000010001000000003f6161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161613f6262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262623f6363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363633d646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464640000010001c00c0001000100000e1000045db8d822',
        journal: [
          [
            'forward',
            'beef010000010000000000003f6161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161613f6262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262623f6363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363633d646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464646464640000010001',
            ['192.0.2.53'],
            500,
            { udp: -1, tcp: -1 },
          ],
        ],
      },
      {
        result: null,
        journal: [['log', 'warn', 'DNS malformed query: qname exceeds 255 octets', { jobId: 'job-pin' }]],
      },
      {
        result: null,
        journal: [['log', 'warn', 'DNS malformed query: qname exceeds 255 octets', { jobId: 'job-pin' }]],
      },
    ]);
  });

  it('rejects a compression pointer in the question', async () => {
    const observed = [
      await run(Buffer.concat([header(), Buffer.from([0xc0, 0x0c]), tail(1, 1)]), resolveDeps(), '10.0.0.9'),
      await run(
        Buffer.concat([header(), Buffer.from([3, 0x61, 0x62, 0x63, 0xc0, 0x0c]), tail(1, 1)]),
        resolveDeps(),
        '10.0.0.9',
      ),
      await run(Buffer.concat([header(), Buffer.from([0x80, 0x0c]), tail(1, 1)]), resolveDeps(), '10.0.0.9'),
    ];
    expect(observed).toStrictEqual([
      {
        result: null,
        journal: [
          ['log', 'warn', 'DNS malformed query: compression pointer in question section', { jobId: 'job-pin' }],
        ],
      },
      {
        result: null,
        journal: [
          ['log', 'warn', 'DNS malformed query: compression pointer in question section', { jobId: 'job-pin' }],
        ],
      },
      {
        result: null,
        journal: [
          ['log', 'warn', 'DNS malformed query: compression pointer in question section', { jobId: 'job-pin' }],
        ],
      },
    ]);
  });

  it('rejects QDCOUNT 0 and QDCOUNT 2', async () => {
    const observed = [
      await run(query('example.com', { qdcount: 0 }), resolveDeps(), '10.0.0.9'),
      await run(query('example.com', { qdcount: 2 }), resolveDeps(), '10.0.0.9'),
    ];
    expect(observed).toStrictEqual([
      { result: null, journal: [['log', 'warn', 'DNS malformed query: no question in query', { jobId: 'job-pin' }]] },
      {
        result: null,
        journal: [
          ['log', 'warn', 'DNS malformed query: multi-question query not supported (qdcount=2)', { jobId: 'job-pin' }],
        ],
      },
    ]);
  });

  it('drops response packets without NOTIMP', async () => {
    const observed = [
      await run(query('example.com', { flags: 0x8100 }), resolveDeps(), '10.0.0.9'),
      await run(query('example.com', { flags: 0x8000 | (2 << 11), qdcount: 0 }), resolveDeps(), '10.0.0.9'),
      await run(header({ flags: 0x8000 | (4 << 11) }), resolveDeps(), '10.0.0.9'),
    ];
    expect(observed).toStrictEqual([
      {
        result: null,
        journal: [['log', 'warn', 'DNS malformed query: packet is a response, not a query', { jobId: 'job-pin' }]],
      },
      {
        result: null,
        journal: [['log', 'warn', 'DNS malformed query: packet is a response, not a query', { jobId: 'job-pin' }]],
      },
      {
        result: null,
        journal: [['log', 'warn', 'DNS malformed query: packet is a response, not a query', { jobId: 'job-pin' }]],
      },
    ]);
  });

  it('answers NOTIMP for non-zero opcodes', async () => {
    const observed = [
      await run(query('example.com', { flags: 0x0100 | (2 << 11), qdcount: 0 }), resolveDeps(), '10.0.0.9'),
      await run(header({ flags: 4 << 11, id: 0x1234 }), resolveDeps(), '10.0.0.9'),
      await run(query('example.com', { flags: 0x0100 | (4 << 11) }), resolveDeps(), '10.0.0.9'),
      await run(query('brokkr.lan', { flags: 5 << 11 }), resolveDeps(), '10.0.0.9'),
    ];
    expect(observed).toStrictEqual([
      { result: 'beef91040000000000000000', journal: [] },
      { result: '1234a0040000000000000000', journal: [] },
      { result: 'beefa1040001000000000000076578616d706c6503636f6d0000010001', journal: [] },
      { result: 'beefa80400010000000000000662726f6b6b72036c616e0000010001', journal: [] },
    ]);
  });
});

describe('DnsServerService lifecycle', () => {
  it('logs owned names, binds UDP and TCP on each interface, and stops', async () => {
    const h = harness();
    const running = h.service.start(JOB);
    await settle();
    const started = observe();
    await tick(1000);
    const polled = observe();
    await h.service.stop('job-stop');
    await running;
    const stopped = observe();
    await tick(5000);
    const observed = { started, polled, stopped, afterStop: observe() };
    expect(observed).toStrictEqual({
      started: [
        ['log', 'info', 'DNS owned names: ["brokkr.lan","pxe-host.lan","zctrl-1.lan"]', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS upstreams: ["192.0.2.53"] (timeoutMs=500, ttl=45s, cacheSize=0)', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server starting', { jobId: 'job-pin' }],
        ['listInterfaces', ['10.0.0.1', '172.16.0.1']],
        ['createSocket', 'udp1'],
        ['udp1', 'on', 'message'],
        ['udp1', 'once', 'error'],
        ['udp1', 'bind', 53, '10.0.0.1'],
        ['udp1', 'removeListener', 'error'],
        ['udp1', 'on', 'error'],
        ['log', 'info', 'DNS listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['createSocket', 'udp2'],
        ['udp2', 'on', 'message'],
        ['udp2', 'once', 'error'],
        ['udp2', 'bind', 53, '172.16.0.1'],
        ['udp2', 'removeListener', 'error'],
        ['udp2', 'on', 'error'],
        ['log', 'info', 'DNS listening on eth1 172.16.0.1:53', { jobId: 'job-pin' }],
        ['createTcpServer', 'tcp1'],
        ['tcp1', 'on', 'connection'],
        ['tcp1', 'on', 'error'],
        ['tcp1', 'listen', 53, '10.0.0.1', 32],
        ['log', 'info', 'DNS TCP listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['createTcpServer', 'tcp2'],
        ['tcp2', 'on', 'connection'],
        ['tcp2', 'on', 'error'],
        ['tcp2', 'listen', 53, '172.16.0.1', 32],
        ['log', 'info', 'DNS TCP listening on eth1 172.16.0.1:53', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server bound 2 UDP + 2 TCP new listener(s) on :53', { jobId: 'job-pin' }],
      ],
      polled: [['listInterfaces', ['10.0.0.1', '172.16.0.1']]],
      stopped: [
        ['udp1', 'close'],
        ['udp2', 'close'],
        ['tcp1', 'close'],
        ['tcp2', 'close'],
        ['onStop'],
        ['log', 'info', 'DNS server stopped', { jobId: 'job-stop' }],
      ],
      afterStop: [],
    });
  });

  it('routes through the app logger when no logger is injected', async () => {
    const h = harness({
      injectLogger: false,
      interfaces: [{ interface: 'wan0', ip: '203.0.113.1' }, ETH0],
      udpBind: (ip) => (ip === '10.0.0.1' ? 'fail' : 'ok'),
    });
    const running = h.service.start(JOB);
    await settle();
    await h.service.stop(JOB);
    await running;
    const observed = observe();
    expect(observed).toStrictEqual([
      ['app', 'info', 'DNS owned names: ["brokkr.lan","pxe-host.lan","zctrl-1.lan"]', { jobId: 'job-pin' }],
      ['app', 'info', 'DNS upstreams: ["192.0.2.53"] (timeoutMs=500, ttl=45s, cacheSize=0)', { jobId: 'job-pin' }],
      ['app', 'info', 'DNS server starting', { jobId: 'job-pin' }],
      ['listInterfaces', ['203.0.113.1', '10.0.0.1']],
      ['createSocket', 'udp1'],
      ['udp1', 'on', 'message'],
      ['udp1', 'once', 'error'],
      ['udp1', 'bind', 53, '203.0.113.1'],
      ['udp1', 'removeListener', 'error'],
      ['udp1', 'on', 'error'],
      ['app', 'info', 'DNS listening on wan0 203.0.113.1:53', { jobId: 'job-pin' }],
      [
        'app',
        'warn',
        'DNS bound to non-private IP wan0 203.0.113.1; expected an isolated provisioning subnet — verify :53 is firewalled',
        { jobId: 'job-pin' },
      ],
      ['createSocket', 'udp2'],
      ['udp2', 'on', 'message'],
      ['udp2', 'once', 'error'],
      ['udp2', 'bind', 53, '10.0.0.1'],
      ['app', 'error', 'DNS bind failed on eth0 10.0.0.1:53: EADDRINUSE', { jobId: 'job-pin' }],
      ['udp2', 'close'],
      ['createTcpServer', 'tcp1'],
      ['tcp1', 'on', 'connection'],
      ['tcp1', 'on', 'error'],
      ['tcp1', 'listen', 53, '203.0.113.1', 32],
      ['app', 'info', 'DNS TCP listening on wan0 203.0.113.1:53', { jobId: 'job-pin' }],
      ['createTcpServer', 'tcp2'],
      ['tcp2', 'on', 'connection'],
      ['tcp2', 'on', 'error'],
      ['tcp2', 'listen', 53, '10.0.0.1', 32],
      ['app', 'info', 'DNS TCP listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
      ['app', 'info', 'DNS server bound 1 UDP + 2 TCP new listener(s) on :53', { jobId: 'job-pin' }],
      ['udp1', 'close'],
      ['tcp1', 'close'],
      ['tcp2', 'close'],
      ['onStop'],
      ['app', 'info', 'DNS server stopped', { jobId: 'job-pin' }],
    ]);
  });

  it('logs a bind failure once and retries quietly until it binds', async () => {
    let udpAttempts = 0;
    let tcpAttempts = 0;
    const h = harness({
      interfaces: [ETH0],
      udpBind: () => (++udpAttempts <= 2 ? 'fail' : 'ok'),
      tcpListen: () => (++tcpAttempts <= 1 ? 'fail' : 'ok'),
    });
    h.plan.closeThrows = true;
    const running = h.service.start(JOB);
    await settle();
    const first = observe();
    h.plan.closeThrows = false;
    await tick(100);
    const second = observe();
    await tick(100);
    const third = observe();
    await tick(999);
    const quiet = observe();
    await tick(1);
    const polled = observe();
    await h.service.stop(JOB);
    await running;
    const observed = { first, second, third, quiet, polled, stopped: observe() };
    expect(observed).toStrictEqual({
      first: [
        ['log', 'info', 'DNS owned names: ["brokkr.lan","pxe-host.lan","zctrl-1.lan"]', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS upstreams: ["192.0.2.53"] (timeoutMs=500, ttl=45s, cacheSize=0)', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server starting', { jobId: 'job-pin' }],
        ['listInterfaces', ['10.0.0.1']],
        ['createSocket', 'udp1'],
        ['udp1', 'on', 'message'],
        ['udp1', 'once', 'error'],
        ['udp1', 'bind', 53, '10.0.0.1'],
        ['log', 'error', 'DNS bind failed on eth0 10.0.0.1:53: EADDRINUSE', { jobId: 'job-pin' }],
        ['udp1', 'close'],
        ['app', 'debug', 'DNS socket close failed after bind error: already closed', { jobId: 'job-pin' }],
        ['createTcpServer', 'tcp1'],
        ['tcp1', 'on', 'connection'],
        ['tcp1', 'on', 'error'],
        ['tcp1', 'listen', 53, '10.0.0.1', 32],
        ['log', 'error', 'DNS TCP bind failed on eth0 10.0.0.1:53: EADDRINUSE', { jobId: 'job-pin' }],
        ['tcp1', 'close'],
        ['app', 'debug', 'DNS TCP server close failed after bind error: already closed', { jobId: 'job-pin' }],
        ['log', 'warn', 'DNS server found no interfaces to bind yet; will retry next reconcile', { jobId: 'job-pin' }],
      ],
      second: [
        ['listInterfaces', ['10.0.0.1']],
        ['createSocket', 'udp2'],
        ['udp2', 'on', 'message'],
        ['udp2', 'once', 'error'],
        ['udp2', 'bind', 53, '10.0.0.1'],
        ['udp2', 'close'],
        ['createTcpServer', 'tcp2'],
        ['tcp2', 'on', 'connection'],
        ['tcp2', 'on', 'error'],
        ['tcp2', 'listen', 53, '10.0.0.1', 32],
        ['log', 'info', 'DNS TCP listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server bound 0 UDP + 1 TCP new listener(s) on :53', { jobId: 'job-pin' }],
      ],
      third: [
        ['listInterfaces', ['10.0.0.1']],
        ['createSocket', 'udp3'],
        ['udp3', 'on', 'message'],
        ['udp3', 'once', 'error'],
        ['udp3', 'bind', 53, '10.0.0.1'],
        ['udp3', 'removeListener', 'error'],
        ['udp3', 'on', 'error'],
        ['log', 'info', 'DNS listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server bound 1 UDP + 0 TCP new listener(s) on :53', { jobId: 'job-pin' }],
      ],
      quiet: [],
      polled: [['listInterfaces', ['10.0.0.1']]],
      stopped: [
        ['udp3', 'close'],
        ['tcp2', 'close'],
        ['onStop'],
        ['log', 'info', 'DNS server stopped', { jobId: 'job-pin' }],
      ],
    });
  });

  it('gives up fast retries after 50 ticks without progress', async () => {
    const h = harness({ interfaces: [ETH0], udpBind: () => 'fail' });
    const running = h.service.start(JOB);
    await settle();
    const first = tally(observe());
    await tick(4900);
    const fast49 = tally(observe());
    await tick(100);
    const fast50 = tally(observe());
    await tick(999);
    const quiet = tally(observe());
    await tick(1);
    const polled = tally(observe());
    await h.service.stop(JOB);
    await running;
    const observed = { first, fast49, fast50, quiet, polled };
    expect(observed).toStrictEqual({
      first: {
        'log info DNS owned names: ["brokkr.lan","pxe-host.lan","zctrl-1.lan"]': 1,
        'log info DNS upstreams: ["192.0.2.53"] (timeoutMs=500, ttl=45s, cacheSize=0)': 1,
        'log info DNS server starting': 1,
        listInterfaces: 1,
        createSocket: 1,
        'udp on': 1,
        'udp once': 1,
        'udp bind': 1,
        'log error DNS bind failed on eth0 10.0.0.1:53: EADDRINUSE': 1,
        'udp close': 1,
        createTcpServer: 1,
        'tcp on': 2,
        'tcp listen': 1,
        'log info DNS TCP listening on eth0 10.0.0.1:53': 1,
        'log info DNS server bound 0 UDP + 1 TCP new listener(s) on :53': 1,
      },
      fast49: { listInterfaces: 49, createSocket: 49, 'udp on': 49, 'udp once': 49, 'udp bind': 49, 'udp close': 49 },
      fast50: { listInterfaces: 1, createSocket: 1, 'udp on': 1, 'udp once': 1, 'udp bind': 1, 'udp close': 1 },
      quiet: {},
      polled: { listInterfaces: 1, createSocket: 1, 'udp on': 1, 'udp once': 1, 'udp bind': 1, 'udp close': 1 },
    });
  });

  it('warns about an empty interface list and binds when interfaces appear', async () => {
    const h = harness({ interfaces: [] });
    const running = h.service.start(JOB);
    await settle();
    const empty = observe();
    await tick(100);
    const stillEmpty = observe();
    h.interfaces.push(ETH0);
    await tick(100);
    const appeared = observe();
    h.interfaces.length = 0;
    await tick(1000);
    const gone = observe();
    await tick(100);
    const goneAgain = observe();
    await h.service.stop(JOB);
    await running;
    const observed = { empty, stillEmpty, appeared, gone, goneAgain, stopped: observe() };
    expect(observed).toStrictEqual({
      empty: [
        ['log', 'info', 'DNS owned names: ["brokkr.lan","pxe-host.lan","zctrl-1.lan"]', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS upstreams: ["192.0.2.53"] (timeoutMs=500, ttl=45s, cacheSize=0)', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server starting', { jobId: 'job-pin' }],
        ['listInterfaces', []],
        ['log', 'warn', 'DNS server found no interfaces to bind yet; will retry next reconcile', { jobId: 'job-pin' }],
      ],
      stillEmpty: [['listInterfaces', []]],
      appeared: [
        ['listInterfaces', ['10.0.0.1']],
        ['createSocket', 'udp1'],
        ['udp1', 'on', 'message'],
        ['udp1', 'once', 'error'],
        ['udp1', 'bind', 53, '10.0.0.1'],
        ['udp1', 'removeListener', 'error'],
        ['udp1', 'on', 'error'],
        ['log', 'info', 'DNS listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['createTcpServer', 'tcp1'],
        ['tcp1', 'on', 'connection'],
        ['tcp1', 'on', 'error'],
        ['tcp1', 'listen', 53, '10.0.0.1', 32],
        ['log', 'info', 'DNS TCP listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server bound 1 UDP + 1 TCP new listener(s) on :53', { jobId: 'job-pin' }],
      ],
      gone: [
        ['listInterfaces', []],
        [
          'log',
          'warn',
          'DNS listen-interface set is empty; server will answer no queries until interfaces appear',
          { jobId: 'job-pin' },
        ],
        ['udp1', 'close'],
        ['log', 'info', 'DNS unbound departed UDP listener on 10.0.0.1:53', { jobId: 'job-pin' }],
        ['tcp1', 'close'],
        ['log', 'info', 'DNS unbound departed TCP listener on 10.0.0.1:53', { jobId: 'job-pin' }],
        ['log', 'warn', 'DNS server found no interfaces to bind yet; will retry next reconcile', { jobId: 'job-pin' }],
      ],
      goneAgain: [['listInterfaces', []]],
      stopped: [['onStop'], ['log', 'info', 'DNS server stopped', { jobId: 'job-pin' }]],
    });
  });

  it('unbinds departed IPs and tolerates close failures', async () => {
    const h = harness();
    const running = h.service.start(JOB);
    await settle();
    observe();
    h.interfaces.splice(1, 1);
    h.plan.closeThrows = true;
    await tick(1000);
    const departed = observe();
    await h.service.stop(JOB);
    await running;
    const observed = { departed, stopped: observe() };
    expect(observed).toStrictEqual({
      departed: [
        ['listInterfaces', ['10.0.0.1']],
        ['udp2', 'close'],
        ['app', 'debug', 'DNS UDP socket close failed on 172.16.0.1: already closed', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS unbound departed UDP listener on 172.16.0.1:53', { jobId: 'job-pin' }],
        ['tcp2', 'close'],
        ['app', 'debug', 'DNS TCP server close failed on 172.16.0.1: already closed', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS unbound departed TCP listener on 172.16.0.1:53', { jobId: 'job-pin' }],
      ],
      stopped: [
        ['udp1', 'close'],
        ['app', 'debug', 'DNS UDP socket close failed during shutdown: already closed', '<none>'],
        ['tcp1', 'close'],
        ['app', 'debug', 'DNS TCP server close failed during shutdown: already closed', '<none>'],
        ['onStop'],
        ['log', 'info', 'DNS server stopped', { jobId: 'job-pin' }],
      ],
    });
  });

  it('closes a UDP socket whose bind completes after release', async () => {
    const h = harness({ interfaces: [ETH0, ETH1], udpBind: () => 'defer' });
    const running = h.service.start(JOB);
    await settle();
    const pending = observe();
    await h.service.stop(JOB);
    const stopped = observe();
    h.plan.closeThrows = true;
    const complete = h.plan.deferred.shift();
    complete?.();
    await settle();
    await running;
    await tick(5000);
    const observed = { pending, stopped, completed: observe(), deferredLeft: h.plan.deferred.length };
    expect(observed).toStrictEqual({
      pending: [
        ['log', 'info', 'DNS owned names: ["brokkr.lan","pxe-host.lan","zctrl-1.lan"]', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS upstreams: ["192.0.2.53"] (timeoutMs=500, ttl=45s, cacheSize=0)', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server starting', { jobId: 'job-pin' }],
        ['listInterfaces', ['10.0.0.1', '172.16.0.1']],
        ['createSocket', 'udp1'],
        ['udp1', 'on', 'message'],
        ['udp1', 'once', 'error'],
        ['udp1', 'bind', 53, '10.0.0.1'],
      ],
      stopped: [['onStop'], ['log', 'info', 'DNS server stopped', { jobId: 'job-pin' }]],
      completed: [
        ['udp1', 'removeListener', 'error'],
        ['udp1', 'close'],
        ['app', 'debug', 'DNS socket close failed during release: already closed', { jobId: 'job-pin' }],
      ],
      deferredLeft: 0,
    });
  });

  it('closes a TCP server whose listen completes after release', async () => {
    const h = harness({ interfaces: [ETH0], tcpListen: () => 'defer' });
    const running = h.service.start(JOB);
    await settle();
    const pending = observe();
    await h.service.stop(JOB);
    const stopped = observe();
    h.plan.closeThrows = true;
    const complete = h.plan.deferred.shift();
    complete?.();
    await settle();
    await running;
    const observed = { pending, stopped, completed: observe() };
    expect(observed).toStrictEqual({
      pending: [
        ['log', 'info', 'DNS owned names: ["brokkr.lan","pxe-host.lan","zctrl-1.lan"]', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS upstreams: ["192.0.2.53"] (timeoutMs=500, ttl=45s, cacheSize=0)', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server starting', { jobId: 'job-pin' }],
        ['listInterfaces', ['10.0.0.1']],
        ['createSocket', 'udp1'],
        ['udp1', 'on', 'message'],
        ['udp1', 'once', 'error'],
        ['udp1', 'bind', 53, '10.0.0.1'],
        ['udp1', 'removeListener', 'error'],
        ['udp1', 'on', 'error'],
        ['log', 'info', 'DNS listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['createTcpServer', 'tcp1'],
        ['tcp1', 'on', 'connection'],
        ['tcp1', 'on', 'error'],
        ['tcp1', 'listen', 53, '10.0.0.1', 32],
      ],
      stopped: [['udp1', 'close'], ['onStop'], ['log', 'info', 'DNS server stopped', { jobId: 'job-pin' }]],
      completed: [
        ['tcp1', 'close'],
        ['app', 'debug', 'DNS TCP server close failed during release: already closed', { jobId: 'job-pin' }],
      ],
    });
  });

  it('closes a TCP server that completes after release without throwing', async () => {
    const h = harness({ interfaces: [ETH0], tcpListen: () => 'defer' });
    const running = h.service.start(JOB);
    await settle();
    await h.service.stop(JOB);
    observe();
    const complete = h.plan.deferred.shift();
    complete?.();
    await settle();
    await running;
    const observed = observe();
    expect(observed).toStrictEqual([['tcp1', 'close']]);
  });

  it('restarts after a stop that came before start', async () => {
    const h = harness({ interfaces: [ETH0] });
    await h.service.stop(JOB);
    const stopped = observe();
    const running = h.service.start(JOB);
    await settle();
    const restarted = observe();
    await h.service.stop(JOB);
    await running;
    const observed = { stopped, restarted, stoppedAgain: observe() };
    expect(observed).toStrictEqual({
      stopped: [['onStop'], ['log', 'info', 'DNS server stopped', { jobId: 'job-pin' }]],
      restarted: [
        ['log', 'info', 'DNS owned names: ["brokkr.lan","pxe-host.lan","zctrl-1.lan"]', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS upstreams: ["192.0.2.53"] (timeoutMs=500, ttl=45s, cacheSize=0)', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server starting', { jobId: 'job-pin' }],
        ['listInterfaces', ['10.0.0.1']],
        ['createSocket', 'udp1'],
        ['udp1', 'on', 'message'],
        ['udp1', 'once', 'error'],
        ['udp1', 'bind', 53, '10.0.0.1'],
        ['udp1', 'removeListener', 'error'],
        ['udp1', 'on', 'error'],
        ['log', 'info', 'DNS listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['createTcpServer', 'tcp1'],
        ['tcp1', 'on', 'connection'],
        ['tcp1', 'on', 'error'],
        ['tcp1', 'listen', 53, '10.0.0.1', 32],
        ['log', 'info', 'DNS TCP listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server bound 1 UDP + 1 TCP new listener(s) on :53', { jobId: 'job-pin' }],
      ],
      stoppedAgain: [
        ['udp1', 'close'],
        ['tcp1', 'close'],
        ['onStop'],
        ['log', 'info', 'DNS server stopped', { jobId: 'job-pin' }],
      ],
    });
  });
});

describe('DnsServerService listeners', () => {
  it('answers UDP messages, truncates large answers and logs send errors', async () => {
    const many: DnsRecordsAtomValue = {
      domains: [
        {
          name: 'zone.test',
          type: 'FORWARD',
          records: Array.from(
            { length: 40 },
            (_, i): DnsRecordEntry => ({
              name: 'many',
              type: 'A',
              value: `10.3.0.${i + 1}`,
              ttl: null,
            }),
          ),
        },
      ],
    };
    const h = harness({
      interfaces: [ETH0],
      readRecords: async () => ({ lookup: new DnsRecordsLookup(many), domains: new Set(['zone.test']) }),
      forwardScript: [
        () => {
          throw new Error('boom');
        },
      ],
    });
    const running = h.service.start(JOB);
    await settle();
    observe();
    const socket = latest(h.udp, '10.0.0.1');
    socket.emitMessage(query('brokkr.lan'), rinfo('10.0.0.9', 5353));
    await settle();
    const owned = observe();
    socket.emitMessage(query('many.zone.test'), rinfo('10.0.0.9', 5353));
    await settle();
    const truncated = observe();
    socket.emitMessage(query('example.com'), rinfo('10.0.0.9', 5353));
    await settle();
    const handlingFailed = observe();
    socket.emitMessage(Buffer.from([1, 2, 3]), rinfo('10.0.0.9', 5353));
    await settle();
    const malformed = observe();
    socket.emitMessage(query('example.com'), rinfo('203.0.113.9', 5353));
    await settle();
    const dropped = observe();
    h.plan.sendError = new Error('ENETUNREACH');
    socket.emitMessage(query('brokkr.lan'), rinfo('10.0.0.9', 5353));
    await settle();
    const sendError = observe();
    socket.emitError(new Error('ECONNREFUSED'));
    const socketError = observe();
    await h.service.stop(JOB);
    await running;
    const observed = { owned, truncated, handlingFailed, malformed, dropped, sendError, socketError };
    expect(observed).toStrictEqual({
      owned: [
        [
          'udp1',
          'send',
          'beef858000010001000000000662726f6b6b72036c616e0000010001c00c000100010000002d00040a000001',
          5353,
          '10.0.0.9',
        ],
      ],
      truncated: [
        ['udp1', 'send', 'beef87800001000000000000046d616e79047a6f6e6504746573740000010001', 5353, '10.0.0.9'],
      ],
      handlingFailed: [
        [
          'forwardTcp',
          'beef01000001000000000000076578616d706c6503636f6d0000010001',
          ['192.0.2.53'],
          500,
          { udp: -1, tcp: -1 },
        ],
        ['log', 'warn', 'DNS message handling failed: boom', { jobId: 'job-pin' }],
      ],
      malformed: [['log', 'warn', 'DNS malformed query: packet shorter than DNS header', { jobId: 'job-pin' }]],
      dropped: [
        [
          'log',
          'warn',
          'DNS dropping query from non-device-network source 203.0.113.9',
          { jobId: 'job-pin' },
        ],
      ],
      sendError: [
        [
          'udp1',
          'send',
          'beef858000010001000000000662726f6b6b72036c616e0000010001c00c000100010000002d00040a000001',
          5353,
          '10.0.0.9',
        ],
        ['log', 'warn', 'DNS send to 10.0.0.9:5353 failed: ENETUNREACH', { jobId: 'job-pin' }],
      ],
      socketError: [['log', 'warn', 'DNS socket error on 10.0.0.1: ECONNREFUSED', { jobId: 'job-pin' }]],
    });
  });

  it('logs one drop line per refused source per window', async () => {
    const h = harness({ interfaces: [ETH0] });
    const running = h.service.start(JOB);
    await settle();
    observe();
    const socket = latest(h.udp, '10.0.0.1');
    let clock = 1_000_000;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const dropLines = async (source: string): Promise<unknown[]> => {
        socket.emitMessage(query('example.com'), rinfo(source, 5353));
        await settle();
        return observe().filter((row) => row[0] === 'log');
      };
      const first = await dropLines('203.0.113.9');
      const repeat = await dropLines('203.0.113.9');
      const other = await dropLines('203.0.113.10');
      clock += 61_000;
      const afterWindow = await dropLines('203.0.113.9');
      expect({ first, repeat, other, afterWindow }).toStrictEqual({
        first: [['log', 'warn', 'DNS dropping query from non-device-network source 203.0.113.9', { jobId: 'job-pin' }]],
        repeat: [],
        other: [['log', 'warn', 'DNS dropping query from non-device-network source 203.0.113.10', { jobId: 'job-pin' }]],
        afterWindow: [
          ['log', 'warn', 'DNS dropping query from non-device-network source 203.0.113.9', { jobId: 'job-pin' }],
        ],
      });
    } finally {
      now.mockRestore();
    }
    await h.service.stop(JOB);
    await running;
  });

  it('uses the latest resolve deps for UDP messages after readRecords changes', async () => {
    const results: Array<DnsRecordsReadResult | null> = [
      { lookup: new DnsRecordsLookup(RECORDS), domains: new Set(['zone.test']) },
      null,
    ];
    const nextRecords = sticky(results);
    const h = harness({ interfaces: [ETH0], readRecords: async () => nextRecords() });
    const running = h.service.start(JOB);
    await settle();
    observe();
    const socket = latest(h.udp, '10.0.0.1');
    socket.emitMessage(query('multi.zone.test'), rinfo('10.0.0.9', 5353));
    await settle();
    const withRecords = observe();
    await tick(1000);
    observe();
    socket.emitMessage(query('multi.zone.test'), rinfo('10.0.0.9', 5353));
    await settle();
    const withoutRecords = observe();
    await h.service.stop(JOB);
    await running;
    const observed = { withRecords, withoutRecords };
    expect(observed).toStrictEqual({
      withRecords: [
        [
          'udp1',
          'send',
          'beef85800001000200000000056d756c7469047a6f6e6504746573740000010001c00c000100010000007800040a010001c00c000100010000007800040a010002',
          5353,
          '10.0.0.9',
        ],
      ],
      withoutRecords: [
        [
          'forwardTcp',
          'beef01000001000000000000056d756c7469047a6f6e6504746573740000010001',
          ['192.0.2.53'],
          500,
          { udp: -1, tcp: -1 },
        ],
        [
          'udp1',
          'send',
          'beef81800001000100000000056d756c7469047a6f6e6504746573740000010001c00c0001000100000e1000045db8d822',
          5353,
          '10.0.0.9',
        ],
      ],
    });
  });

  it('enforces the TCP connection limit and refuses connections after release', async () => {
    const h = harness({ interfaces: [ETH0], config: dnsConfig({ tcpMaxConnections: 2 }) });
    const running = h.service.start(JOB);
    await settle();
    observe();
    const server = latest(h.tcp, '10.0.0.1');
    const c1 = new FakeConn('c1', '10.0.0.9', '10.0.0.1');
    const c2 = new FakeConn('c2', '10.0.0.10', '10.0.0.1');
    const c3 = new FakeConn('c3', '10.0.0.11', '10.0.0.1');
    const c4 = new FakeConn('c4', '10.0.0.12', '10.0.0.1');
    server.emitConnection(c1);
    server.emitConnection(c2);
    const accepted = observe();
    server.emitConnection(c3);
    const limited = observe();
    c1.emitClose();
    server.emitConnection(c4);
    const reopened = observe();
    server.emitError(new Error('ECONNRESET'));
    const serverError = observe();
    await h.service.stop(JOB);
    await running;
    const stopped = observe();
    server.emitConnection(new FakeConn('c5', '10.0.0.13', '10.0.0.1'));
    const observed = { accepted, limited, reopened, serverError, stopped, afterRelease: observe() };
    expect(observed).toStrictEqual({
      accepted: [
        ['c1', 'on', 'close'],
        ['c1', 'on', 'timeout'],
        ['c1', 'setTimeout', 5000],
        ['c1', 'on', 'data'],
        ['c1', 'on', 'end'],
        ['c1', 'on', 'error'],
        ['c1', 'on', 'close'],
        ['c2', 'on', 'close'],
        ['c2', 'on', 'timeout'],
        ['c2', 'setTimeout', 5000],
        ['c2', 'on', 'data'],
        ['c2', 'on', 'end'],
        ['c2', 'on', 'error'],
        ['c2', 'on', 'close'],
      ],
      limited: [
        ['log', 'warn', 'DNS TCP connection limit reached on 10.0.0.1; dropping connection', { jobId: 'job-pin' }],
        ['c3', 'destroy'],
      ],
      reopened: [
        ['c1', 'destroy'],
        ['c4', 'on', 'close'],
        ['c4', 'on', 'timeout'],
        ['c4', 'setTimeout', 5000],
        ['c4', 'on', 'data'],
        ['c4', 'on', 'end'],
        ['c4', 'on', 'error'],
        ['c4', 'on', 'close'],
      ],
      serverError: [['log', 'warn', 'DNS TCP server error on 10.0.0.1: ECONNRESET', { jobId: 'job-pin' }]],
      stopped: [
        ['udp1', 'close'],
        ['tcp1', 'close'],
        ['c2', 'destroy'],
        ['c4', 'destroy'],
        ['onStop'],
        ['log', 'info', 'DNS server stopped', { jobId: 'job-pin' }],
      ],
      afterRelease: [['c5', 'destroy']],
    });
  });

  it('resolves TCP queries with the remote address or an empty source', async () => {
    const h = harness({
      interfaces: [ETH0],
      servedCidrs: ['198.51.100.0/24'],
      config: dnsConfig({ tcpMaxConnections: 10 }),
    });
    const running = h.service.start(JOB);
    await settle();
    observe();
    const server = latest(h.tcp, '10.0.0.1');
    const local = new FakeConn('c1', '10.0.0.9', '10.0.0.77');
    const noLocal = new FakeConn('c2', '10.0.0.9');
    const anonymous = new FakeConn('c3', undefined, '10.0.0.1');
    const served = new FakeConn('c4', '198.51.100.7', '10.0.0.1');
    for (const conn of [local, noLocal, anonymous, served]) server.emitConnection(conn);
    observe();
    local.emitData(frame(query('brokkr.lan')));
    await settle();
    const owned = observe();
    noLocal.emitData(frame(query('brokkr.lan')));
    await settle();
    const fallbackIp = observe();
    anonymous.emitData(frame(query('example.com')));
    await settle();
    const emptySource = observe();
    anonymous.emitData(frame(query('brokkr.lan')));
    await settle();
    const afterTeardown = observe();
    served.emitData(frame(query('example.com')));
    await settle();
    const servedSource = observe();
    await h.service.stop(JOB);
    await running;
    const observed = { owned, fallbackIp, emptySource, afterTeardown, servedSource, stopped: observe() };
    expect(observed).toStrictEqual({
      owned: [
        ['c1', 'setTimeout', 5000],
        ['c1', 'write', '002cbeef858000010001000000000662726f6b6b72036c616e0000010001c00c000100010000002d00040a00004d'],
      ],
      fallbackIp: [
        ['c2', 'setTimeout', 5000],
        ['c2', 'write', '002cbeef858000010001000000000662726f6b6b72036c616e0000010001c00c000100010000002d00040a000001'],
      ],
      emptySource: [
        ['c3', 'setTimeout', 5000],
        [
          'log',
          'warn',
          'DNS dropping query from non-device-network source ',
          { jobId: 'job-pin' },
        ],
        ['c3', 'destroy'],
      ],
      afterTeardown: [],
      servedSource: [
        ['c4', 'setTimeout', 5000],
        [
          'forwardTcp',
          'beef01000001000000000000076578616d706c6503636f6d0000010001',
          ['192.0.2.53'],
          500,
          { udp: -1, tcp: -1 },
        ],
        [
          'c4',
          'write',
          '002dbeef81800001000100000000076578616d706c6503636f6d0000010001c00c0001000100000e1000045db8d822',
        ],
      ],
      stopped: [
        ['udp1', 'close'],
        ['tcp1', 'close'],
        ['c1', 'destroy'],
        ['c2', 'destroy'],
        ['c3', 'destroy'],
        ['c4', 'destroy'],
        ['onStop'],
        ['log', 'info', 'DNS server stopped', { jobId: 'job-pin' }],
      ],
    });
  });

  it('passes the TCP limits from config to each connection', async () => {
    const h = harness({
      interfaces: [ETH0],
      config: dnsConfig({ tcpMaxQueriesPerConn: 1, tcpIdleTimeoutMs: 1234, tcpMaxMessageBytes: 40 }),
    });
    const running = h.service.start(JOB);
    await settle();
    observe();
    const server = latest(h.tcp, '10.0.0.1');
    const conn = new FakeConn('c1', '10.0.0.9', '10.0.0.1');
    server.emitConnection(conn);
    const connected = observe();
    conn.emitData(Buffer.concat([frame(query('brokkr.lan')), frame(query('brokkr.lan', { id: 2 }))]));
    await settle();
    const queries = observe();
    const big = new FakeConn('c2', '10.0.0.9', '10.0.0.1');
    server.emitConnection(big);
    observe();
    big.emitData(frame(query('a-name-long-enough-to-pass-forty.example')));
    await settle();
    const oversized = observe();
    await h.service.stop(JOB);
    await running;
    const observed = { connected, queries, oversized };
    expect(observed).toStrictEqual({
      connected: [
        ['c1', 'on', 'close'],
        ['c1', 'on', 'timeout'],
        ['c1', 'setTimeout', 1234],
        ['c1', 'on', 'data'],
        ['c1', 'on', 'end'],
        ['c1', 'on', 'error'],
        ['c1', 'on', 'close'],
      ],
      queries: [
        ['c1', 'setTimeout', 1234],
        ['c1', 'write', '002cbeef858000010001000000000662726f6b6b72036c616e0000010001c00c000100010000002d00040a000001'],
        ['c1', 'destroy'],
      ],
      oversized: [
        ['c2', 'setTimeout', 1234],
        ['c2', 'destroy'],
      ],
    });
  });
});

describe('DnsServerService config refresh', () => {
  it('enables from the zone atom, ignores unchanged and errored reads', async () => {
    const reader = scriptedReader([zoneOk(atom()), zoneOk(atom()), { ok: false, reason: 'error' }]);
    const h = harness({ interfaces: [ETH0], config: dnsConfig({ enabled: false }), configReader: reader });
    const running = h.service.start(JOB);
    await settle();
    const enabled = observe();
    await tick(1000);
    const unchanged = observe();
    await tick(1000);
    const errored = observe();
    await h.service.stop(JOB);
    await running;
    const observed = { enabled, unchanged, errored };
    expect(observed).toStrictEqual({
      enabled: [
        ['log', 'info', 'DNS owned names: ["brokkr.lan","pxe-host.lan","zctrl-1.lan"]', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS upstreams: ["192.0.2.53"] (timeoutMs=500, ttl=45s, cacheSize=0)', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server starting', { jobId: 'job-pin' }],
        ['reader', 'zone', 'job-pin'],
        ['reader', 'prefix', 'job-pin'],
        ['onPrefixOverrides', []],
        ['log', 'info', 'DNS config changed via atom; applying live reconfiguration', { jobId: 'job-pin' }],
        ['listInterfaces', ['10.0.0.1']],
        ['createSocket', 'udp1'],
        ['udp1', 'on', 'message'],
        ['udp1', 'once', 'error'],
        ['udp1', 'bind', 53, '10.0.0.1'],
        ['udp1', 'removeListener', 'error'],
        ['udp1', 'on', 'error'],
        ['log', 'info', 'DNS listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['createTcpServer', 'tcp1'],
        ['tcp1', 'on', 'connection'],
        ['tcp1', 'on', 'error'],
        ['tcp1', 'listen', 53, '10.0.0.1', 32],
        ['log', 'info', 'DNS TCP listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server bound 1 UDP + 1 TCP new listener(s) on :53', { jobId: 'job-pin' }],
      ],
      unchanged: [
        ['reader', 'zone', 'job-pin'],
        ['reader', 'prefix', 'job-pin'],
        ['onPrefixOverrides', []],
        ['listInterfaces', ['10.0.0.1']],
      ],
      errored: [
        ['reader', 'zone', 'job-pin'],
        ['listInterfaces', ['10.0.0.1']],
      ],
    });
  });

  it('applies prefix overrides, keeps config on a failed override read and resets affinity', async () => {
    const reader = scriptedReader(
      [zoneOk(atom())],
      [
        prefixOk(),
        prefixOk([
          ['p2', { serveDns: false, upstreamOverride: ['192.0.2.99'] }],
          ['p1', { serveDns: null, upstreamOverride: ['198.51.100.53'], cidr: '10.0.0.0/24' }],
        ]),
        { ok: false },
        prefixOk(),
      ],
    );
    const h = harness({
      interfaces: [ETH0],
      configReader: reader,
      forwardFallback: (q, opts) => {
        opts.affinity.udp = 1;
        return upstreamAnswer(q, 60);
      },
    });
    const running = h.service.start(JOB);
    await settle();
    observe();
    const socket = latest(h.udp, '10.0.0.1');
    const ask = async (): Promise<Entry[]> => {
      socket.emitMessage(query('example.com'), rinfo('10.0.0.9', 5353));
      await settle();
      return observe();
    };
    const before = await ask();
    const affinityKept = await ask();
    await tick(1000);
    const overridden = observe();
    const afterOverride = await ask();
    await tick(1000);
    const failedRead = observe();
    const afterFailedRead = await ask();
    await tick(1000);
    const cleared = observe();
    const afterCleared = await ask();
    await h.service.stop(JOB);
    await running;
    const observed = {
      before,
      affinityKept,
      overridden,
      afterOverride,
      failedRead,
      afterFailedRead,
      cleared,
      afterCleared,
    };
    expect(observed).toStrictEqual({
      before: [
        [
          'forwardTcp',
          'beef01000001000000000000076578616d706c6503636f6d0000010001',
          ['192.0.2.53'],
          500,
          { udp: -1, tcp: -1 },
        ],
        [
          'udp1',
          'send',
          'beef81800001000100000000076578616d706c6503636f6d0000010001c00c000100010000003c00045db8d822',
          5353,
          '10.0.0.9',
        ],
      ],
      affinityKept: [
        [
          'forwardTcp',
          'beef01000001000000000000076578616d706c6503636f6d0000010001',
          ['192.0.2.53'],
          500,
          { udp: 1, tcp: -1 },
        ],
        [
          'udp1',
          'send',
          'beef81800001000100000000076578616d706c6503636f6d0000010001c00c000100010000003c00045db8d822',
          5353,
          '10.0.0.9',
        ],
      ],
      overridden: [
        ['reader', 'zone', 'job-pin'],
        ['reader', 'prefix', 'job-pin'],
        ['onPrefixOverrides', ['p2', 'p1']],
        ['log', 'info', 'DNS config changed via atom; applying live reconfiguration', { jobId: 'job-pin' }],
        ['listInterfaces', ['10.0.0.1']],
      ],
      afterOverride: [
        [
          'forwardTcp',
          'beef01000001000000000000076578616d706c6503636f6d0000010001',
          ['198.51.100.53'],
          500,
          { udp: -1, tcp: -1 },
        ],
        [
          'udp1',
          'send',
          'beef81800001000100000000076578616d706c6503636f6d0000010001c00c000100010000003c00045db8d822',
          5353,
          '10.0.0.9',
        ],
      ],
      failedRead: [
        ['reader', 'zone', 'job-pin'],
        ['reader', 'prefix', 'job-pin'],
        ['listInterfaces', ['10.0.0.1']],
      ],
      afterFailedRead: [
        [
          'forwardTcp',
          'beef01000001000000000000076578616d706c6503636f6d0000010001',
          ['198.51.100.53'],
          500,
          { udp: 1, tcp: -1 },
        ],
        [
          'udp1',
          'send',
          'beef81800001000100000000076578616d706c6503636f6d0000010001c00c000100010000003c00045db8d822',
          5353,
          '10.0.0.9',
        ],
      ],
      cleared: [
        ['reader', 'zone', 'job-pin'],
        ['reader', 'prefix', 'job-pin'],
        ['onPrefixOverrides', []],
        ['log', 'info', 'DNS config changed via atom; applying live reconfiguration', { jobId: 'job-pin' }],
        ['listInterfaces', ['10.0.0.1']],
      ],
      afterCleared: [
        [
          'forwardTcp',
          'beef01000001000000000000076578616d706c6503636f6d0000010001',
          ['192.0.2.53'],
          500,
          { udp: -1, tcp: -1 },
        ],
        [
          'udp1',
          'send',
          'beef81800001000100000000076578616d706c6503636f6d0000010001c00c000100010000003c00045db8d822',
          5353,
          '10.0.0.9',
        ],
      ],
    });
  });

  it('clears the cache on a non-cache change and rebuilds it on a cache parameter change', async () => {
    const reader = scriptedReader([
      zoneOk(atom({ cacheSize: 10 })),
      zoneOk(atom({ cacheSize: 10, ttlSeconds: 50 })),
      zoneOk(atom({ cacheSize: 10, ttlSeconds: 50, negTtlSeconds: 5 })),
      zoneOk(atom({ cacheSize: 0, ttlSeconds: 50, negTtlSeconds: 5 })),
    ]);
    const h = harness({
      interfaces: [ETH0],
      config: dnsConfig({ enabled: false, cacheSize: 0 }),
      configReader: reader,
    });
    const running = h.service.start(JOB);
    await settle();
    observe();
    const socket = latest(h.udp, '10.0.0.1');
    const askTwice = async (): Promise<Record<string, number>> => {
      socket.emitMessage(query('example.com', { id: 1 }), rinfo('10.0.0.9', 5353));
      await settle();
      socket.emitMessage(query('example.com', { id: 2 }), rinfo('10.0.0.9', 5353));
      await settle();
      return tally(observe());
    };
    const cached = await askTwice();
    await tick(1000);
    const ttlChange = tally(observe());
    const afterClear = await askTwice();
    await tick(1000);
    const negChange = tally(observe());
    const afterRebuild = await askTwice();
    await tick(1000);
    const disabledCache = tally(observe());
    const afterDisable = await askTwice();
    await h.service.stop(JOB);
    await running;
    const observed = { cached, ttlChange, afterClear, negChange, afterRebuild, disabledCache, afterDisable };
    expect(observed).toStrictEqual({
      cached: { forwardTcp: 1, 'udp send': 2 },
      ttlChange: {
        'reader zone': 1,
        'reader prefix': 1,
        onPrefixOverrides: 1,
        'log info DNS config changed via atom; applying live reconfiguration': 1,
        listInterfaces: 1,
      },
      afterClear: { forwardTcp: 1, 'udp send': 2 },
      negChange: {
        'reader zone': 1,
        'reader prefix': 1,
        onPrefixOverrides: 1,
        'log info DNS config changed via atom; applying live reconfiguration': 1,
        listInterfaces: 1,
      },
      afterRebuild: { forwardTcp: 1, 'udp send': 2 },
      disabledCache: {
        'reader zone': 1,
        'reader prefix': 1,
        onPrefixOverrides: 1,
        'log info DNS config changed via atom; applying live reconfiguration': 1,
        listInterfaces: 1,
      },
      afterDisable: { forwardTcp: 2, 'udp send': 2 },
    });
  });

  it('closes sockets when disabled and when the zone atom is withdrawn', async () => {
    const reader = scriptedReader([
      zoneOk(atom()),
      zoneOk(atom({ enabled: false })),
      zoneOk(atom()),
      { ok: false, reason: 'missing' },
    ]);
    const h = harness({ interfaces: [ETH0], config: dnsConfig({ enabled: false }), configReader: reader });
    const running = h.service.start(JOB);
    await settle();
    const enabled = observe();
    await tick(1000);
    const disabled = observe();
    await tick(100);
    const reenabled = observe();
    await tick(1000);
    const withdrawn = observe();
    await tick(100);
    const baseline = observe();
    await h.service.stop(JOB);
    await running;
    const observed = { enabled, disabled, reenabled, withdrawn, baseline };
    expect(observed).toStrictEqual({
      enabled: [
        ['log', 'info', 'DNS owned names: ["brokkr.lan","pxe-host.lan","zctrl-1.lan"]', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS upstreams: ["192.0.2.53"] (timeoutMs=500, ttl=45s, cacheSize=0)', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server starting', { jobId: 'job-pin' }],
        ['reader', 'zone', 'job-pin'],
        ['reader', 'prefix', 'job-pin'],
        ['onPrefixOverrides', []],
        ['log', 'info', 'DNS config changed via atom; applying live reconfiguration', { jobId: 'job-pin' }],
        ['listInterfaces', ['10.0.0.1']],
        ['createSocket', 'udp1'],
        ['udp1', 'on', 'message'],
        ['udp1', 'once', 'error'],
        ['udp1', 'bind', 53, '10.0.0.1'],
        ['udp1', 'removeListener', 'error'],
        ['udp1', 'on', 'error'],
        ['log', 'info', 'DNS listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['createTcpServer', 'tcp1'],
        ['tcp1', 'on', 'connection'],
        ['tcp1', 'on', 'error'],
        ['tcp1', 'listen', 53, '10.0.0.1', 32],
        ['log', 'info', 'DNS TCP listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server bound 1 UDP + 1 TCP new listener(s) on :53', { jobId: 'job-pin' }],
      ],
      disabled: [
        ['reader', 'zone', 'job-pin'],
        ['reader', 'prefix', 'job-pin'],
        ['onPrefixOverrides', []],
        ['log', 'info', 'DNS config changed via atom; applying live reconfiguration', { jobId: 'job-pin' }],
        ['udp1', 'close'],
        ['tcp1', 'close'],
      ],
      reenabled: [
        ['reader', 'zone', 'job-pin'],
        ['reader', 'prefix', 'job-pin'],
        ['onPrefixOverrides', []],
        ['log', 'info', 'DNS config changed via atom; applying live reconfiguration', { jobId: 'job-pin' }],
        ['listInterfaces', ['10.0.0.1']],
        ['createSocket', 'udp2'],
        ['udp2', 'on', 'message'],
        ['udp2', 'once', 'error'],
        ['udp2', 'bind', 53, '10.0.0.1'],
        ['udp2', 'removeListener', 'error'],
        ['udp2', 'on', 'error'],
        ['log', 'info', 'DNS listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['createTcpServer', 'tcp2'],
        ['tcp2', 'on', 'connection'],
        ['tcp2', 'on', 'error'],
        ['tcp2', 'listen', 53, '10.0.0.1', 32],
        ['log', 'info', 'DNS TCP listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server bound 1 UDP + 1 TCP new listener(s) on :53', { jobId: 'job-pin' }],
      ],
      withdrawn: [
        ['reader', 'zone', 'job-pin'],
        ['log', 'info', 'DNS config changed via atom; applying live reconfiguration', { jobId: 'job-pin' }],
        ['udp2', 'close'],
        ['tcp2', 'close'],
      ],
      baseline: [['reader', 'zone', 'job-pin']],
    });
  });

  it('restarts the poll timer when pollMs changes and rebuilds owned names', async () => {
    const reader = scriptedReader([
      zoneOk(atom()),
      zoneOk(atom({ pollMs: 300, ownedDomain: 'pxe.test', hostnames: ['boot-a'] })),
    ]);
    const h = harness({ interfaces: [ETH0], configReader: reader });
    const running = h.service.start(JOB);
    await settle();
    const first = observe();
    await tick(1000);
    const changed = observe();
    await tick(299);
    const quiet = observe();
    await tick(1);
    const fastPoll = observe();
    const socket = latest(h.udp, '10.0.0.1');
    socket.emitMessage(query('boot-a.pxe.test'), rinfo('10.0.0.9', 5353));
    await settle();
    socket.emitMessage(query('brokkr.lan'), rinfo('10.0.0.9', 5353));
    await settle();
    const answers = observe();
    await h.service.stop(JOB);
    await running;
    const observed = { first, changed, quiet, fastPoll, answers };
    expect(observed).toStrictEqual({
      first: [
        ['log', 'info', 'DNS owned names: ["brokkr.lan","pxe-host.lan","zctrl-1.lan"]', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS upstreams: ["192.0.2.53"] (timeoutMs=500, ttl=45s, cacheSize=0)', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server starting', { jobId: 'job-pin' }],
        ['reader', 'zone', 'job-pin'],
        ['reader', 'prefix', 'job-pin'],
        ['onPrefixOverrides', []],
        ['listInterfaces', ['10.0.0.1']],
        ['createSocket', 'udp1'],
        ['udp1', 'on', 'message'],
        ['udp1', 'once', 'error'],
        ['udp1', 'bind', 53, '10.0.0.1'],
        ['udp1', 'removeListener', 'error'],
        ['udp1', 'on', 'error'],
        ['log', 'info', 'DNS listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['createTcpServer', 'tcp1'],
        ['tcp1', 'on', 'connection'],
        ['tcp1', 'on', 'error'],
        ['tcp1', 'listen', 53, '10.0.0.1', 32],
        ['log', 'info', 'DNS TCP listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server bound 1 UDP + 1 TCP new listener(s) on :53', { jobId: 'job-pin' }],
      ],
      changed: [
        ['reader', 'zone', 'job-pin'],
        ['reader', 'prefix', 'job-pin'],
        ['onPrefixOverrides', []],
        ['log', 'info', 'DNS config changed via atom; applying live reconfiguration', { jobId: 'job-pin' }],
        ['listInterfaces', ['10.0.0.1']],
      ],
      quiet: [],
      fastPoll: [
        ['reader', 'zone', 'job-pin'],
        ['reader', 'prefix', 'job-pin'],
        ['onPrefixOverrides', []],
        ['listInterfaces', ['10.0.0.1']],
      ],
      answers: [
        [
          'udp1',
          'send',
          'beef8580000100010000000006626f6f742d610370786504746573740000010001c00c000100010000002d00040a000001',
          5353,
          '10.0.0.9',
        ],
        [
          'forwardTcp',
          'beef010000010000000000000662726f6b6b72036c616e0000010001',
          ['192.0.2.53'],
          500,
          { udp: -1, tcp: -1 },
        ],
        [
          'udp1',
          'send',
          'beef818000010001000000000662726f6b6b72036c616e0000010001c00c0001000100000e1000045db8d822',
          5353,
          '10.0.0.9',
        ],
      ],
    });
  });

  it('logs reconcile failures from the config reader and readRecords', async () => {
    const reader = scriptedReader([new Error('redis down'), zoneOk(atom())]);
    let recordsCalls = 0;
    const h = harness({
      interfaces: [ETH0],
      configReader: reader,
      readRecords: async () => {
        recordsCalls += 1;
        if (recordsCalls === 1) throw new Error('records unavailable');
        return null;
      },
    });
    const running = h.service.start(JOB);
    await settle();
    const configFailed = observe();
    await tick(100);
    const recordsFailed = observe();
    await tick(100);
    const recovered = observe();
    await h.service.stop(JOB);
    await running;
    const observed = { configFailed, recordsFailed, recovered };
    expect(observed).toStrictEqual({
      configFailed: [
        ['log', 'info', 'DNS owned names: ["brokkr.lan","pxe-host.lan","zctrl-1.lan"]', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS upstreams: ["192.0.2.53"] (timeoutMs=500, ttl=45s, cacheSize=0)', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server starting', { jobId: 'job-pin' }],
        ['reader', 'zone', 'job-pin'],
        ['log', 'warn', 'DNS reconcile failed: redis down', { jobId: 'job-pin' }],
      ],
      recordsFailed: [
        ['reader', 'zone', 'job-pin'],
        ['reader', 'prefix', 'job-pin'],
        ['onPrefixOverrides', []],
        ['log', 'warn', 'DNS reconcile failed: records unavailable', { jobId: 'job-pin' }],
      ],
      recovered: [
        ['reader', 'zone', 'job-pin'],
        ['reader', 'prefix', 'job-pin'],
        ['onPrefixOverrides', []],
        ['listInterfaces', ['10.0.0.1']],
        ['createSocket', 'udp1'],
        ['udp1', 'on', 'message'],
        ['udp1', 'once', 'error'],
        ['udp1', 'bind', 53, '10.0.0.1'],
        ['udp1', 'removeListener', 'error'],
        ['udp1', 'on', 'error'],
        ['log', 'info', 'DNS listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['createTcpServer', 'tcp1'],
        ['tcp1', 'on', 'connection'],
        ['tcp1', 'on', 'error'],
        ['tcp1', 'listen', 53, '10.0.0.1', 32],
        ['log', 'info', 'DNS TCP listening on eth0 10.0.0.1:53', { jobId: 'job-pin' }],
        ['log', 'info', 'DNS server bound 1 UDP + 1 TCP new listener(s) on :53', { jobId: 'job-pin' }],
      ],
    });
  });
});

describe('DnsServerService live reconfiguration of TCP listeners', () => {
  it('forwards TCP queries on an existing listener to the upstreams of the new config', async () => {
    const reader = scriptedReader([zoneOk(atom()), zoneOk(atom({ upstreamResolvers: ['192.0.2.99'] }))]);
    const h = harness({ interfaces: [ETH0], configReader: reader });
    const running = h.service.start(JOB);
    await settle();
    await tick(1000);
    observe();
    const server = latest(h.tcp, '10.0.0.1');
    const conn = new FakeConn('c1', '10.0.0.9', '10.0.0.1');
    server.emitConnection(conn);
    conn.emitData(frame(query('example.com')));
    await settle();
    const forwards = observe().filter((entry) => entry[0] === 'forwardTcp');
    await h.service.stop(JOB);
    await running;
    expect(forwards).toStrictEqual([
      [
        'forwardTcp',
        'beef01000001000000000000076578616d706c6503636f6d0000010001',
        ['192.0.2.99'],
        500,
        { udp: -1, tcp: -1 },
      ],
    ]);
  });
});
