// Pins DhcpServerService's observable behaviour: every logger, socket, packet-socket, store, recorder, publish and telemetry call.
// All dependencies are injected fakes (no real sockets, /sys or network); timers are faked and the clock is fixed.
import type { RemoteInfo, Socket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DhcpServerService, type DhcpServerDeps } from '../dhcp-manager.service.js';
import { buildFrame, ipToBuffer } from '../l2/frame.js';
import { MAGIC_COOKIE, OPTIONS_OFFSET, macToBytes } from '../protocol.js';
import { iface, makeAtom, makeRuntimeConfig, type DhcpAtomValue, type NetworkInterface } from './test-factories.js';

const rec = vi.hoisted(() => {
  const lines: string[] = [];
  const gauges: Array<{
    name: string;
    callback: (result: { observe(value: number, attrs?: Record<string, unknown>): void }) => void;
  }> = [];
  return { lines, gauges };
});

vi.mock('@repo/telemetry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@repo/telemetry')>();
  const instrument = (kind: string, meterName: string, name: string, options?: { description?: string }) => {
    rec.lines.push(`meter ${meterName} ${kind} ${name} "${options?.description ?? ''}"`);
    return {
      add: (value: number, attrs?: Record<string, unknown>): void => {
        rec.lines.push(`${name} +${value} ${JSON.stringify(attrs ?? {})}`);
      },
      record: (value: number, attrs?: Record<string, unknown>): void => {
        rec.lines.push(`${name} =${value} ${JSON.stringify(attrs ?? {})}`);
      },
      addCallback: (
        callback: (result: { observe(value: number, attrs?: Record<string, unknown>): void }) => void,
      ): void => {
        rec.gauges.push({ name, callback });
      },
      removeCallback: (): void => {
        rec.lines.push(`${name} removeCallback`);
      },
    };
  };
  return {
    ...actual,
    getTelemetryMeter: (meterName: string) => ({
      createCounter: (name: string, options?: { description?: string }) =>
        instrument('counter', meterName, name, options),
      createUpDownCounter: (name: string, options?: { description?: string }) =>
        instrument('updown', meterName, name, options),
      createHistogram: (name: string, options?: { description?: string }) =>
        instrument('histogram', meterName, name, options),
      createGauge: (name: string, options?: { description?: string }) => instrument('gauge', meterName, name, options),
      createObservableGauge: (name: string, options?: { description?: string }) =>
        instrument('observable-gauge', meterName, name, options),
      createObservableCounter: (name: string, options?: { description?: string }) =>
        instrument('observable-counter', meterName, name, options),
      createObservableUpDownCounter: (name: string, options?: { description?: string }) =>
        instrument('observable-updown', meterName, name, options),
      addBatchObservableCallback: (): void => {
        rec.lines.push(`meter ${meterName} addBatchObservableCallback`);
      },
      removeBatchObservableCallback: (): void => {
        rec.lines.push(`meter ${meterName} removeBatchObservableCallback`);
      },
    }),
  };
});

vi.mock('../../logger/logger.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger/logger.service.js')>();
  const sink =
    (level: string) =>
    async (message: string, context?: unknown): Promise<void> => {
      rec.lines.push(`log.${level} ${message} ${JSON.stringify(context ?? null)}`);
    };
  return {
    ...actual,
    logDebug: sink('debug'),
    logInfo: sink('info'),
    logWarning: sink('warning'),
    logError: sink('error'),
  };
});

const IMPORT_TRACE = rec.lines
  .splice(0)
  .filter((line) => line.includes('brokkr.dhcp'))
  .sort();

const JOB = 'job-1';
const CLIENT_MAC = '00:0b:82:01:fc:42';
const OTHER_MAC = '00:0b:82:01:fc:43';
const THIRD_MAC = '00:0b:82:01:fc:44';
const ETH0 = iface('eth0', '10.0.0.1');
const ETH1 = iface('eth1', '172.16.0.1');
const DISCOVER = 1;
const REQUEST = 3;
const DECLINE = 4;
const OPT_REQUESTED_IP = 50;
const OPT_SERVER_ID = 54;
const OPT_VENDOR_CLASS = 60;

type LeaseStoreT = NonNullable<DhcpServerDeps['leaseStore']>;
type LeaseRecordT = Awaited<ReturnType<LeaseStoreT['loadAll']>>[number];
type ZoneOps = Awaited<ReturnType<NonNullable<DhcpServerDeps['readZoneOps']>>>;
type PacketPlan = 'ok' | 'addon' | 'nic';

interface World {
  interfaces: NetworkInterface[];
  atoms: ReadonlyMap<string, DhcpAtomValue> | null;
  atomsError: string | null;
  zoneOps: ZoneOps;
  leader: boolean;
  claimWins: boolean;
  claimError: string | null;
  bindFail: string[];
  bindDefer: boolean;
  setBroadcastThrow: string[];
  sendFail: string[];
  closeThrow: string[];
  packet: Record<string, PacketPlan>;
  ifindex: Record<string, number>;
  liveIfindex: Record<string, number | null>;
  packetSendThrow: boolean;
  packetCloseThrow: boolean;
  loadAllError: string | null;
  storedLeases: LeaseRecordT[];
  revocations: string[];
  revocationsError: string | null;
  pruneError: string | null;
  peerDnsIp: string | null;
  peerDnsError: string | null;
  peerServerIds: string[];
  peerServerIdsError: string | null;
  onStopError: string | null;
}

interface HarnessOptions {
  config?: Partial<ReturnType<typeof makeRuntimeConfig>>;
  zoneOps?: boolean;
  resolveIfindex?: boolean;
  leaderTtlSeconds?: number;
}

interface RawFrameT {
  ifindex: number;
  srcMac: Buffer;
  frame: Buffer;
}

interface FakePacket {
  readonly isNative: boolean;
  readonly ifindex: number;
  readonly ifMac: Buffer;
  onFrame(handler: (raw: RawFrameT) => void): void;
  send(ifindex: number, dstMac: Buffer, frame: Buffer): void;
  close(): void;
  inject(frame: Buffer): void;
}

function isThunk(value: unknown): value is () => void {
  return typeof value === 'function';
}

function isSendCallback(value: unknown): value is (error: Error | null, bytes: number) => void {
  return typeof value === 'function';
}

class FakeUdp extends EventEmitter implements Socket {
  pendingBind: (() => void) | null = null;

  constructor(
    readonly id: string,
    private readonly w: World,
  ) {
    super();
    this.on('removeListener', (event: string | symbol) => {
      rec.lines.push(`${this.id} -${String(event)}`);
    });
    this.on('newListener', (event: string | symbol) => {
      rec.lines.push(`${this.id} +${String(event)}`);
    });
    rec.lines.push(`${this.id} created`);
  }

  private note(call: string): void {
    rec.lines.push(`${this.id} ${call}`);
  }

  addMembership(): void {
    this.note('addMembership');
  }
  address(): AddressInfo {
    this.note('address');
    return { address: '0.0.0.0', family: 'IPv4', port: 0 };
  }
  bind(...args: unknown[]): this {
    const [port, address, callback] = args;
    const key = `${String(port)}@${String(address)}`;
    this.note(`bind ${key}`);
    if (this.w.bindFail.includes(key)) {
      this.emit('error', new Error(`EADDRINUSE ${key}`));
    } else if (isThunk(callback)) {
      if (this.w.bindDefer) this.pendingBind = callback;
      else callback();
    }
    return this;
  }
  close(): this {
    this.note('close');
    if (this.w.closeThrow.includes(this.id)) throw new Error(`EBADF ${this.id}`);
    return this;
  }
  connect(): void {
    this.note('connect');
  }
  disconnect(): void {
    this.note('disconnect');
  }
  dropMembership(): void {
    this.note('dropMembership');
  }
  getRecvBufferSize(): number {
    return 0;
  }
  getSendBufferSize(): number {
    return 0;
  }
  getSendQueueSize(): number {
    return 0;
  }
  getSendQueueCount(): number {
    return 0;
  }
  ref(): this {
    this.note('ref');
    return this;
  }
  remoteAddress(): AddressInfo {
    this.note('remoteAddress');
    return { address: '0.0.0.0', family: 'IPv4', port: 0 };
  }
  send(...args: unknown[]): void {
    const [msg, port, address, callback] = args;
    const bytes = Buffer.isBuffer(msg) ? msg.toString('hex') : String(msg);
    this.note(`send ${String(address)}:${String(port)} ${bytes}`);
    if (isSendCallback(callback)) {
      callback(this.w.sendFail.includes(this.id) ? new Error(`EHOSTUNREACH ${this.id}`) : null, 0);
    }
  }
  setBroadcast(flag: boolean): void {
    this.note(`setBroadcast ${String(flag)}`);
    if (this.w.setBroadcastThrow.includes(this.id)) throw new Error(`EACCES ${this.id}`);
  }
  setMulticastInterface(): void {
    this.note('setMulticastInterface');
  }
  setMulticastLoopback(flag: boolean): boolean {
    return flag;
  }
  setMulticastTTL(ttl: number): number {
    return ttl;
  }
  setRecvBufferSize(): void {
    this.note('setRecvBufferSize');
  }
  setSendBufferSize(): void {
    this.note('setSendBufferSize');
  }
  setTTL(ttl: number): number {
    return ttl;
  }
  unref(): this {
    this.note('unref');
    return this;
  }
  addSourceSpecificMembership(): void {
    this.note('addSourceSpecificMembership');
  }
  dropSourceSpecificMembership(): void {
    this.note('dropSourceSpecificMembership');
  }
  [Symbol.asyncDispose](): Promise<void> {
    this.note('asyncDispose');
    return Promise.resolve();
  }
}

function makePacket(ifname: string, ifindex: number, w: World): FakePacket {
  let handler: ((raw: RawFrameT) => void) | null = null;
  const tag = `pkt ${ifname}/${ifindex}`;
  return {
    isNative: false,
    ifindex,
    ifMac: Buffer.from([2, 0, 0, 0, 0, ifindex]),
    onFrame: (next) => {
      rec.lines.push(`${tag} onFrame`);
      handler = next;
    },
    send: (index, dstMac, frame) => {
      rec.lines.push(`${tag} send ${index} ${dstMac.toString('hex')} ${frame.toString('hex')}`);
      if (w.packetSendThrow) throw new Error(`ENETDOWN ${ifname}`);
    },
    close: () => {
      rec.lines.push(`${tag} close`);
      if (w.packetCloseThrow) throw new Error(`EBADF ${ifname}`);
    },
    inject: (frame) => handler?.({ ifindex, srcMac: macToBytes(CLIENT_MAC), frame }),
  };
}

function makeWorld(overrides: Partial<World>): World {
  return {
    interfaces: [ETH0],
    atoms: new Map([['p1', atom()]]),
    atomsError: null,
    zoneOps: null,
    leader: true,
    claimWins: false,
    claimError: null,
    bindFail: [],
    bindDefer: false,
    setBroadcastThrow: [],
    sendFail: [],
    closeThrow: [],
    packet: {},
    ifindex: {},
    liveIfindex: {},
    packetSendThrow: false,
    packetCloseThrow: false,
    loadAllError: null,
    storedLeases: [],
    revocations: [],
    revocationsError: null,
    pruneError: null,
    peerDnsIp: null,
    peerDnsError: null,
    peerServerIds: [],
    peerServerIdsError: null,
    onStopError: null,
    ...overrides,
  };
}

function harness(overrides: Partial<World> = {}, options: HarnessOptions = {}) {
  const w = makeWorld(overrides);
  const udp = new Map<string, FakeUdp>();
  const packets = new Map<string, FakePacket>();
  let udpCount = 0;
  let replyCount = 0;
  const store: LeaseStoreT = {
    loadAll: async () => {
      rec.lines.push('store loadAll');
      if (w.loadAllError !== null) throw new Error(w.loadAllError);
      return [...w.storedLeases];
    },
    put: async (lease) => {
      rec.lines.push(`store put ${JSON.stringify(lease)}`);
    },
    delete: async (lease) => {
      rec.lines.push(`store delete ${JSON.stringify(lease)}`);
    },
    pruneExpired: async (nowSeconds) => {
      rec.lines.push(`store pruneExpired ${nowSeconds}`);
      if (w.pruneError !== null) throw new Error(w.pruneError);
      return 0;
    },
    takeRevocations: async () => {
      rec.lines.push('store takeRevocations');
      if (w.revocationsError !== null) throw new Error(w.revocationsError);
      return w.revocations.splice(0);
    },
  };
  const deps: DhcpServerDeps = {
    config: makeRuntimeConfig({ leaderPollMs: 1000, ...options.config }),
    resolvePrimary: (opts, discover) => {
      rec.lines.push(`resolvePrimary ${JSON.stringify(opts ?? null)}`);
      const clientFacing = opts?.clientFacingOnly === true;
      const list = (discover?.() ?? []).filter((i) => !clientFacing || !i.name.startsWith('lo'));
      const first = list[0];
      if (first === undefined) return null;
      return {
        ip: first.ip,
        netmask: first.netmask,
        prefix: first.prefix,
        network: first.network,
        broadcast: 'unused',
      };
    },
    resolveInterfaces: () => {
      rec.lines.push('resolveInterfaces');
      return [...w.interfaces];
    },
    createSocket: () => {
      udpCount += 1;
      const socket = new FakeUdp(`udp${udpCount}`, w);
      udp.set(socket.id, socket);
      return socket;
    },
    createReplySocket: () => {
      replyCount += 1;
      const socket = new FakeUdp(`rep${replyCount}`, w);
      udp.set(socket.id, socket);
      return socket;
    },
    createPacketSocket: (ifname) => {
      const plan = w.packet[ifname] ?? 'addon';
      rec.lines.push(`createPacketSocket ${ifname} ${plan}`);
      if (plan === 'addon') return { kind: 'addon-unavailable', reason: 'afpacket.node missing' };
      if (plan === 'nic') return { kind: 'nic-error', nicError: `ENODEV ${ifname}` };
      const socket = makePacket(ifname, w.ifindex[ifname] ?? 1, w);
      packets.set(ifname, socket);
      return { kind: 'ok', socket };
    },
    resolveIfindex:
      options.resolveIfindex === true
        ? (ifname) => {
            const live = w.liveIfindex[ifname] ?? null;
            rec.lines.push(`resolveIfindex ${ifname} ${String(live)}`);
            return live;
          }
        : undefined,
    isLeader: () => {
      rec.lines.push(`isLeader ${String(w.leader)}`);
      return w.leader;
    },
    claimLeadershipIfVacant: async () => {
      rec.lines.push('claimLeadershipIfVacant');
      if (w.claimError !== null) throw new Error(w.claimError);
      if (w.claimWins) w.leader = true;
      return w.claimWins;
    },
    leaderTtlSeconds: options.leaderTtlSeconds,
    logger: {
      info: (message, context) => {
        rec.lines.push(`info ${message} ${JSON.stringify(context)}`);
      },
      warn: (message, context) => {
        rec.lines.push(`warn ${message} ${JSON.stringify(context)}`);
      },
      error: (message, context) => {
        rec.lines.push(`error ${message} ${JSON.stringify(context)}`);
      },
    },
    leaseStore: store,
    resolvePeerDnsIp: async (jobId) => {
      rec.lines.push(`resolvePeerDnsIp ${jobId}`);
      if (w.peerDnsError !== null) throw new Error(w.peerDnsError);
      return w.peerDnsIp;
    },
    resolvePeerServerIds: async (jobId) => {
      rec.lines.push(`resolvePeerServerIds ${jobId}`);
      if (w.peerServerIdsError !== null) throw new Error(w.peerServerIdsError);
      return new Set(w.peerServerIds);
    },
    readAtoms: async (jobId) => {
      rec.lines.push(`readAtoms ${jobId}`);
      if (w.atomsError !== null) throw new Error(w.atomsError);
      return w.atoms;
    },
    readZoneOps:
      options.zoneOps === true
        ? async (jobId) => {
            rec.lines.push(`readZoneOps ${jobId} at ${Date.now()}`);
            return w.zoneOps;
          }
        : undefined,
    acceptSource: () => true,
    publishAtomServedIps: (ips, relayedCidrs) => {
      rec.lines.push(`publish ${JSON.stringify(ips)} ${JSON.stringify(relayedCidrs ?? null)}`);
    },
    onStop: async () => {
      rec.lines.push('onStop');
      if (w.onStopError !== null) throw new Error(w.onStopError);
    },
    recordPxeDecision: async (mac, decision, mode, atMs) => {
      rec.lines.push(`recordPxeDecision ${mac} ${decision} ${mode} ${atMs}`);
    },
    recordClientLease: async (mac, outcome, mode, ip, atMs) => {
      rec.lines.push(`recordClientLease ${mac} ${outcome} ${mode} ${ip} ${atMs}`);
    },
  };
  const svc = new DhcpServerService(deps);
  const socket = (id: string): FakeUdp => {
    const found = udp.get(id);
    if (found === undefined) throw new Error(`no socket ${id}`);
    return found;
  };
  const packet = (ifname: string): FakePacket => {
    const found = packets.get(ifname);
    if (found === undefined) throw new Error(`no packet socket ${ifname}`);
    return found;
  };
  const note = (line: string): void => {
    rec.lines.push(line);
  };
  const health = (): void => {
    const snapshot = svc.getStandbyHealth();
    rec.lines.push(`health ${JSON.stringify(snapshot)}`);
  };
  return { svc, w, socket, packet, note, health };
}

function atom(overrides: Partial<DhcpAtomValue> = {}): DhcpAtomValue {
  return makeAtom({
    subnet: '10.0.0.0/24',
    pools: [{ start: '10.0.0.10', end: '10.0.0.20' }],
    routers: ['10.0.0.1'],
    dnsServers: ['10.0.0.1'],
    ...overrides,
  });
}

function eth1Atom(overrides: Partial<DhcpAtomValue> = {}): DhcpAtomValue {
  return atom({
    subnet: '172.16.0.0/24',
    pools: [{ start: '172.16.0.10', end: '172.16.0.20' }],
    routers: ['172.16.0.1'],
    dnsServers: ['172.16.0.1'],
    ...overrides,
  });
}

function relayedAtom(subnetOctet: number, relayAgentIp: string): DhcpAtomValue {
  return atom({
    subnet: `10.${subnetOctet}.0.0/24`,
    pools: [{ start: `10.${subnetOctet}.0.10`, end: `10.${subnetOctet}.0.20` }],
    routers: [`10.${subnetOctet}.0.1`],
    dnsServers: [],
    relay: { relayAgentIp },
  });
}

interface WireOptions {
  type: number;
  xid?: number;
  mac?: string;
  ciaddr?: string;
  giaddr?: string;
  broadcast?: boolean;
  options?: Array<[number, Buffer]>;
}

function wire(o: WireOptions): Buffer {
  const head = Buffer.alloc(OPTIONS_OFFSET);
  head[0] = 1;
  head[1] = 1;
  head[2] = 6;
  head.writeUInt32BE(o.xid ?? 0x3903f326, 4);
  head.writeUInt16BE(o.broadcast === true ? 0x8000 : 0, 10);
  ipToBuffer(o.ciaddr ?? '0.0.0.0').copy(head, 12);
  ipToBuffer(o.giaddr ?? '0.0.0.0').copy(head, 24);
  macToBytes(o.mac ?? CLIENT_MAC).copy(head, 28);
  head.writeUInt32BE(MAGIC_COOKIE, 236);
  const parts: Buffer[] = [head, Buffer.from([53, 1, o.type])];
  for (const [code, value] of o.options ?? []) parts.push(Buffer.from([code, value.length]), value);
  parts.push(Buffer.from([255]));
  return Buffer.concat(parts);
}

function frameOf(payload: Buffer): Buffer {
  return buildFrame({
    srcMac: macToBytes(CLIENT_MAC),
    dstMac: Buffer.alloc(6, 0xff),
    srcIp: ipToBuffer('0.0.0.0'),
    dstIp: ipToBuffer('255.255.255.255'),
    srcPort: 68,
    dstPort: 67,
    payload,
  });
}

function rinfo(address: string, port: number, size = 300): RemoteInfo {
  return { address, port, family: 'IPv4', size };
}

const PXE_VENDOR: [number, Buffer] = [OPT_VENDOR_CLASS, Buffer.from('PXEClient:Arch:00000', 'ascii')];

function ipOpt(code: number, ip: string): [number, Buffer] {
  return [code, ipToBuffer(ip)];
}

async function settle(): Promise<void> {
  for (let i = 0; i < 60; i += 1) await Promise.resolve();
}

async function tick(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

function collectGauges(): void {
  for (const gauge of rec.gauges) {
    gauge.callback({
      observe: (value, attrs) => {
        rec.lines.push(`gauge ${gauge.name} ${value} ${JSON.stringify(attrs ?? {})}`);
      },
    });
  }
}

describe('DhcpServerService behaviour pin', () => {
  beforeEach(() => {
    rec.lines.length = 0;
    rec.gauges.length = 0;
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('t01 constructor registers telemetry and stop before start only runs the stop hook', async () => {
    const h = harness();
    h.note(`import ${JSON.stringify(IMPORT_TRACE)}`);
    collectGauges();
    h.note(`serverId ${JSON.stringify(h.svc.getServerId())}`);
    h.note(`name ${h.svc.name}`);
    h.health();
    await h.svc.stop(JOB);
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'import ["meter brokkr-bridge counter brokkr.dhcp.messages \\"DHCP messages handled and replies produced by the engine, by message type\\""]',
      'serverId ""',
      'name dhcp_server',
      'isLeader true',
      'health {"isLeader":true,"hydrated":false,"answering":false,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":null}',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t02 start binds :67 and reply sockets, broadcasts DISCOVER replies, then stop closes everything', async () => {
    const h = harness({}, { config: { pruneIntervalMs: 60_000 } });
    const started = h.svc.start(JOB);
    await settle();
    h.note(`serverId ${h.svc.getServerId()}`);
    h.health();
    h.socket('udp1').emit('message', wire({ type: DISCOVER }), rinfo('0.0.0.0', 68));
    h.socket('udp1').emit('message', wire({ type: DISCOVER }), rinfo('0.0.0.0', 68));
    await settle();
    collectGauges();
    await tick(1000);
    await h.svc.stop(JOB);
    await started;
    h.health();
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'serverId 10.0.0.1',
      'isLeader true',
      'health {"isLeader":true,"hydrated":true,"answering":true,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1000000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106003903f32600000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1000000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106003903f32600000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'gauge brokkr.dhcp.leases_active 0 {"subnet":"10.0.0.0/24"}',
      'gauge brokkr.dhcp.pool_size 11 {"subnet":"10.0.0.0/24"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'udp1 close',
      'rep1 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
      'isLeader true',
      'health {"isLeader":true,"hydrated":false,"answering":false,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
    ]);
  });

  it('t03 a failed :67 bind is retried next poll; setBroadcast and late socket errors are logged', async () => {
    const h = harness({ bindFail: ['67@0.0.0.0'], setBroadcastThrow: ['udp2'] });
    const started = h.svc.start(JOB);
    await settle();
    h.health();
    h.w.bindFail = [];
    await tick(1000);
    h.socket('udp2').emit('error', new Error('ECONNRESET'));
    h.w.closeThrow = ['udp2'];
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'error DHCP bind failed on 0.0.0.0:67: EADDRINUSE 67@0.0.0.0 {"jobId":"job-1"}',
      'udp1 close',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'health {"isLeader":true,"hydrated":true,"answering":true,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp2 created',
      'udp2 +message',
      'udp2 +error',
      'udp2 bind 67@0.0.0.0',
      'udp2 -error',
      'udp2 setBroadcast true',
      'warn DHCP setBroadcast failed: EACCES udp2 {"jobId":"job-1"}',
      'udp2 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'warn DHCP socket error: ECONNRESET {"jobId":"job-1"}',
      'udp2 close',
      'log.debug DHCP socket close failed during unbind: EBADF udp2 {"jobId":"job-1"}',
      'rep1 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t04 stop during a pending bind closes the late-bound socket', async () => {
    const h = harness({ bindDefer: true, closeThrow: ['udp1'] });
    const started = h.svc.start(JOB);
    await settle();
    await h.svc.stop(JOB);
    const pending = h.socket('udp1').pendingBind;
    if (pending === null) throw new Error('bind was not pending');
    pending();
    await settle();
    await started;
    h.health();
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
      'udp1 -error',
      'udp1 close',
      'log.debug DHCP socket close failed during release: EBADF udp1 {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'health {"isLeader":true,"hydrated":true,"answering":true,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
    ]);
  });

  it('t05 PROXY binds :4011 first, answers PXE to the sender, latches the allowlist refusal warning, tears down on empty atoms', async () => {
    const h = harness({
      atoms: new Map([
        [
          'p1',
          atom({
            mode: 'PROXY',
            nextServer: '10.0.0.7',
            ipxeBuildTarget: 'SNPONLY',
            proxyAllowedMacs: [CLIENT_MAC],
            proxyPeerAuthoritative: true,
          }),
        ],
      ]),
    });
    const started = h.svc.start(JOB);
    await settle();
    h.health();
    h.socket('udp1').emit(
      'message',
      wire({ type: REQUEST, ciaddr: '10.0.0.50', options: [PXE_VENDOR] }),
      rinfo('10.0.0.50', 4011),
    );
    h.socket('udp1').emit(
      'message',
      wire({ type: REQUEST, mac: OTHER_MAC, ciaddr: '10.0.0.51', options: [PXE_VENDOR] }),
      rinfo('10.0.0.51', 4011),
    );
    h.socket('udp1').emit(
      'message',
      wire({ type: REQUEST, mac: OTHER_MAC, ciaddr: '10.0.0.51', options: [PXE_VENDOR] }),
      rinfo('10.0.0.51', 4011),
    );
    h.socket('udp2').emit('message', wire({ type: DISCOVER, options: [PXE_VENDOR] }), rinfo('0.0.0.0', 68));
    await settle();
    h.w.atoms = new Map();
    await tick(1000);
    h.health();
    h.socket('udp2').emit('message', wire({ type: DISCOVER }), rinfo('0.0.0.0', 68));
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 4011@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:4011 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'udp2 created',
      'udp2 +message',
      'udp2 +error',
      'udp2 bind 67@0.0.0.0',
      'udp2 -error',
      'udp2 setBroadcast true',
      'udp2 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'health {"isLeader":true,"hydrated":true,"answering":true,"pxePortBound":true,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"request"}',
      'brokkr.dhcp.messages +1 {"type":"ack"}',
      'recordPxeDecision 00:0b:82:01:fc:42 offered PROXY 1000000',
      'udp1 send 10.0.0.50:4011 020106003903f3260000000000000000000000000a00000700000000000b8201fc420000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000736e706f6e6c792d616d6436342e6566690000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010536040a0000013c09505845436c69656e74420831302e302e302e374312736e706f6e6c792d616d6436342e656669002b04060108ffff0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"request"}',
      'brokkr.dhcp.proxy_refusals +1 {}',
      'error PXE-110 The zone controller heard this machine and refused it: 00:0b:82:01:fc:43 is not in the proxy allowlist. The machine sent a PXE request that the proxy allowlist refused, so cabling and firmware are fine. Add its PXE MAC to the prefix proxy allowlist in the hub prefix DHCP settings. {"jobId":""}',
      'recordPxeDecision 00:0b:82:01:fc:43 refused-allowlist PROXY 1000000',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"request"}',
      'brokkr.dhcp.proxy_refusals +1 {}',
      'recordPxeDecision 00:0b:82:01:fc:43 refused-allowlist PROXY 1000000',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'recordPxeDecision 00:0b:82:01:fc:42 offered PROXY 1000000',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106003903f3260000000000000000000000000a00000700000000000b8201fc420000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000736e706f6e6c792d616d6436342e6566690000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000013c09505845436c69656e74420831302e302e302e374312736e706f6e6c792d616d6436342e656669002b04060108ffff0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'publish [] null',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"teardown"}',
      'udp1 close',
      'info DHCP atom config empty/all-OFF: engine torn down, packets dropped {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'rep1 close',
      'resolveInterfaces',
      'isLeader true',
      'health {"isLeader":true,"hydrated":false,"answering":false,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'udp2 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t06 a PROXY :4011 bind failure keeps :67 down', async () => {
    const h = harness({
      atoms: new Map([['p1', atom({ mode: 'PROXY', nextServer: '10.0.0.7', ipxeBuildTarget: 'SNPONLY' })]]),
      bindFail: ['4011@0.0.0.0'],
    });
    const started = h.svc.start(JOB);
    await settle();
    h.health();
    h.w.bindFail = [];
    await tick(1000);
    h.health();
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'warn PXE-04: DHCP atom p1 (10.0.0.0/24) runs PROXY mode with no external authoritative DHCP server declared — PXE clients get boot options but no lease authority exists on this segment. Declare the external server on the prefix\'s DHCP settings in the hub UI, or configure the prefix as AUTHORITATIVE. {"jobId":"job-1"}',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 4011@0.0.0.0',
      'udp1 -error',
      'error DHCP bind failed on 0.0.0.0:4011: EADDRINUSE 4011@0.0.0.0 {"jobId":"job-1"}',
      'udp1 close',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'health {"isLeader":true,"hydrated":true,"answering":true,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp2 created',
      'udp2 +message',
      'udp2 +error',
      'udp2 bind 4011@0.0.0.0',
      'udp2 -error',
      'udp2 setBroadcast true',
      'udp2 +error',
      'info DHCP listening on 0.0.0.0:4011 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'udp3 created',
      'udp3 +message',
      'udp3 +error',
      'udp3 bind 67@0.0.0.0',
      'udp3 -error',
      'udp3 setBroadcast true',
      'udp3 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'health {"isLeader":true,"hydrated":true,"answering":true,"pxePortBound":true,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'udp3 close',
      'udp2 close',
      'rep1 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t07 AUTHORITATIVE with PXE boot binds :67 then :4011, and a :67 failure never leaves :4011 bound', async () => {
    const h = harness({
      atoms: new Map([['p1', atom({ nextServer: '10.0.0.7', ipxeBuildTarget: 'SNPONLY' })]]),
      bindFail: ['67@0.0.0.0'],
    });
    const started = h.svc.start(JOB);
    await settle();
    h.health();
    h.w.bindFail = [];
    await tick(1000);
    h.health();
    h.w.atoms = new Map([['p1', atom({ leaseTtlSeconds: 7200 })]]);
    await tick(1000);
    h.health();
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'error DHCP bind failed on 0.0.0.0:67: EADDRINUSE 67@0.0.0.0 {"jobId":"job-1"}',
      'udp1 close',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'health {"isLeader":true,"hydrated":true,"answering":true,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp2 created',
      'udp2 +message',
      'udp2 +error',
      'udp2 bind 67@0.0.0.0',
      'udp2 -error',
      'udp2 setBroadcast true',
      'udp2 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'udp3 created',
      'udp3 +message',
      'udp3 +error',
      'udp3 bind 4011@0.0.0.0',
      'udp3 -error',
      'udp3 setBroadcast true',
      'udp3 +error',
      'info DHCP listening on 0.0.0.0:4011 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'health {"isLeader":true,"hydrated":true,"answering":true,"pxePortBound":true,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'store loadAll',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"config_change"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp3 close',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'health {"isLeader":true,"hydrated":true,"answering":true,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'udp2 close',
      'rep1 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t08 a standby drops requests and tracks claim failures, hydrates and answers after winning, resets on loss', async () => {
    const h = harness({
      leader: false,
      claimError: 'redis down',
      storedLeases: [{ ip: '10.0.0.15', mac: 'aa:bb:cc:dd:ee:01', hostname: null, expiresAt: 999_999 }],
    });
    const started = h.svc.start(JOB);
    await settle();
    h.health();
    h.socket('udp1').emit('message', wire({ type: DISCOVER }), rinfo('0.0.0.0', 68));
    h.w.claimError = null;
    h.w.claimWins = true;
    await tick(1000);
    h.health();
    h.socket('udp1').emit('message', wire({ type: DISCOVER }), rinfo('0.0.0.0', 68));
    await settle();
    h.w.leader = false;
    h.w.claimWins = false;
    await tick(1000);
    h.health();
    h.socket('udp1').emit('message', wire({ type: DISCOVER }), rinfo('0.0.0.0', 68));
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader false',
      'claimLeadershipIfVacant',
      'warn DHCP opportunistic leadership claim failed: redis down {"jobId":"job-1"}',
      'isLeader false',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'isLeader false',
      'health {"isLeader":false,"hydrated":false,"answering":false,"pxePortBound":false,"claimFailureCount":1,"lastClaimError":"redis down","hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'isLeader false',
      'brokkr.dhcp.messages +1 {"type":"dropped_standby"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader false',
      'claimLeadershipIfVacant',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'health {"isLeader":true,"hydrated":true,"answering":true,"pxePortBound":false,"claimFailureCount":1,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1001000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106003903f32600000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader false',
      'claimLeadershipIfVacant',
      'isLeader false',
      'info DHCP server lost leadership; now dropping packets (socket stays bound) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'isLeader false',
      'health {"isLeader":false,"hydrated":false,"answering":false,"pxePortBound":false,"claimFailureCount":1,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'isLeader false',
      'brokkr.dhcp.messages +1 {"type":"dropped_standby"}',
      'udp1 close',
      'rep1 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t09 a leader that cannot hydrate retries every 250 ms, latches one stall warning past the TTL, then answers', async () => {
    const h = harness({ loadAllError: 'ECONNREFUSED' }, { leaderTtlSeconds: 1 });
    const started = h.svc.start(JOB);
    await settle();
    h.health();
    h.socket('udp1').emit('message', wire({ type: DISCOVER }), rinfo('0.0.0.0', 68));
    for (let i = 0; i < 5; i += 1) await tick(250);
    h.health();
    h.w.loadAllError = null;
    await tick(250);
    h.health();
    h.socket('udp1').emit('message', wire({ type: DISCOVER }), rinfo('0.0.0.0', 68));
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'error DHCP lease hydrate failed (lease store error (ECONNREFUSED)); will NOT answer until hydrate succeeds, retrying {"jobId":"job-1"}',
      'isLeader true',
      'health {"isLeader":true,"hydrated":false,"answering":false,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":1000000,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"dropped_standby"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'error DHCP lease hydrate failed (lease store error (ECONNREFUSED)); will NOT answer until hydrate succeeds, retrying {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'error DHCP lease hydrate failed (lease store error (ECONNREFUSED)); will NOT answer until hydrate succeeds, retrying {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'error DHCP lease hydrate failed (lease store error (ECONNREFUSED)); will NOT answer until hydrate succeeds, retrying {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'error DHCP lease hydrate failed (lease store error (ECONNREFUSED)); will NOT answer until hydrate succeeds, retrying {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'error DHCP lease hydrate failed (lease store error (ECONNREFUSED)); will NOT answer until hydrate succeeds, retrying {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'error DHCP lease hydrate failed (lease store error (ECONNREFUSED)); will NOT answer until hydrate succeeds, retrying {"jobId":"job-1"}',
      'warn DHCP leader holds the lock but cannot hydrate; failover is blocked {"jobId":"job-1"}',
      'isLeader true',
      'health {"isLeader":true,"hydrated":false,"answering":false,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":1000000,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'health {"isLeader":true,"hydrated":true,"answering":true,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1001500',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106003903f32600000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'udp1 close',
      'rep1 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t10 AF_PACKET answers frames, dedups inside the window, drops dgram copies under full coverage, routes relay, broadcast, NAK and malformed input', async () => {
    const h = harness({
      atoms: new Map([['p1', atom({ relay: { relayAgentIp: '10.0.0.254' } })]]),
      packet: { eth0: 'ok' },
      ifindex: { eth0: 7 },
    });
    const started = h.svc.start(JOB);
    await settle();
    const eth0 = h.packet('eth0');
    eth0.inject(frameOf(wire({ type: DISCOVER, xid: 1 })));
    eth0.inject(frameOf(wire({ type: DISCOVER, xid: 1 })));
    await tick(500);
    eth0.inject(frameOf(wire({ type: DISCOVER, xid: 1 })));
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 5 }), rinfo('0.0.0.0', 68));
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 6 }), rinfo('10.0.0.50', 68));
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 2, giaddr: '10.0.0.254' }), rinfo('10.0.0.254', 67));
    eth0.inject(frameOf(wire({ type: DISCOVER, xid: 3, broadcast: true })));
    eth0.inject(
      frameOf(
        wire({
          type: REQUEST,
          xid: 4,
          options: [ipOpt(OPT_REQUESTED_IP, '10.0.0.99'), ipOpt(OPT_SERVER_ID, '10.0.0.1')],
        }),
      ),
    );
    eth0.inject(Buffer.from('0011223344', 'hex'));
    eth0.inject(frameOf(Buffer.from('not a dhcp packet', 'ascii')));
    h.socket('udp1').emit('message', Buffer.from('garbage', 'ascii'), rinfo('10.0.0.50', 68));
    await settle();
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 ok',
      'pkt eth0/7 onFrame',
      'info AF_PACKET DHCP transport active on: eth0 {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1000000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'pkt eth0/7 send 7 000b8201fc42 000b8201fc4202000000000708004500024000004000401124a30a0000010a00000a00430044022c9d7d020106000000000100000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'isLeader true',
      'isLeader true',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1000500',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'pkt eth0/7 send 7 000b8201fc42 000b8201fc4202000000000708004500024000004000401124a30a0000010a00000a00430044022c9d7d020106000000000100000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1000500',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'udp1 send 10.0.0.254:67 020106000000000200000000000000000a00000a0a0000010a0000fe000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1000500',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'pkt eth0/7 send 7 ffffffffffff ffffffffffff0200000000070800450002400000400040112ead0a000001ffffffff00430044022c2785020106000000000300008000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"request"}',
      'brokkr.dhcp.messages +1 {"type":"nak"}',
      'pkt eth0/7 send 7 ffffffffffff ffffffffffff0200000000070800450002400000400040112ead0a000001ffffffff00430044022cf29302010600000000040000800000000000000000000000000000000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010636040a000001ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'warn DHCP AF_PACKET malformed frame on eth0: frame too short for Ethernet header: 5 < 14 {"jobId":"job-1"}',
      'isLeader true',
      'warn DHCP malformed AF_PACKET frame on eth0: packet 17 shorter than minimum 240 {"jobId":"job-1"}',
      'warn DHCP malformed packet from 10.0.0.50: packet 7 shorter than minimum 240 {"jobId":"job-1"}',
      'udp1 close',
      'rep1 close',
      'pkt eth0/7 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t11 dedup keeps unexpired entries past the map cap and frees them after the window', async () => {
    const h = harness({ packet: { eth0: 'ok' }, ifindex: { eth0: 7 } });
    const started = h.svc.start(JOB);
    await settle();
    const eth0 = h.packet('eth0');
    const sends = (): number => rec.lines.filter((line) => line.startsWith('pkt eth0/7 send')).length;
    const summary: string[] = [];
    for (let xid = 1; xid <= 300; xid += 1) eth0.inject(frameOf(wire({ type: DISCOVER, xid })));
    summary.push(`after 300 distinct: ${sends()}`);
    eth0.inject(frameOf(wire({ type: DISCOVER, xid: 1 })));
    summary.push(`resend inside window: ${sends()}`);
    await tick(499);
    eth0.inject(frameOf(wire({ type: DISCOVER, xid: 2 })));
    summary.push(`resend at 499 ms: ${sends()}`);
    await tick(1);
    eth0.inject(frameOf(wire({ type: DISCOVER, xid: 1 })));
    summary.push(`resend at 500 ms: ${sends()}`);
    await h.svc.stop(JOB);
    await started;
    expect(summary).toEqual([
      'after 300 distinct: 300',
      'resend inside window: 300',
      'resend at 499 ms: 300',
      'resend at 500 ms: 301',
    ]);
  });

  it('t12 dgram routing: renewal unicast on the receiving socket, NAK by source IP, send and setBroadcast failures', async () => {
    const h = harness();
    const started = h.svc.start(JOB);
    await settle();
    h.socket('udp1').emit(
      'message',
      wire({ type: DISCOVER, xid: 5, options: [ipOpt(OPT_REQUESTED_IP, '10.0.0.12')] }),
      rinfo('0.0.0.0', 68),
    );
    h.socket('udp1').emit(
      'message',
      wire({
        type: REQUEST,
        xid: 6,
        options: [ipOpt(OPT_REQUESTED_IP, '10.0.0.12'), ipOpt(OPT_SERVER_ID, '10.0.0.1')],
      }),
      rinfo('0.0.0.0', 68),
    );
    h.socket('rep1').emit('message', wire({ type: REQUEST, ciaddr: '10.0.0.12', xid: 7 }), rinfo('10.0.0.12', 68));
    h.socket('udp1').emit(
      'message',
      wire({
        type: REQUEST,
        xid: 8,
        options: [ipOpt(OPT_REQUESTED_IP, '10.0.0.99'), ipOpt(OPT_SERVER_ID, '10.0.0.1')],
      }),
      rinfo('0.0.0.0', 68),
    );
    h.w.sendFail = ['rep1'];
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 9 }), rinfo('0.0.0.0', 68));
    h.w.sendFail = [];
    h.w.setBroadcastThrow = ['rep1'];
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 10 }), rinfo('0.0.0.0', 68));
    await settle();
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.12 1000000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000500000000000000000a00000c0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"request"}',
      'store put {"ip":"10.0.0.12","mac":"00:0b:82:01:fc:42","hostname":null,"expiresAt":4600}',
      'recordClientLease 00:0b:82:01:fc:42 leased AUTHORITATIVE 10.0.0.12 1000000',
      'brokkr.dhcp.messages +1 {"type":"ack"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000600000000000000000a00000c0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010536040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"request"}',
      'store put {"ip":"10.0.0.12","mac":"00:0b:82:01:fc:42","hostname":null,"expiresAt":4600}',
      'recordClientLease 00:0b:82:01:fc:42 leased AUTHORITATIVE 10.0.0.12 1000000',
      'brokkr.dhcp.messages +1 {"type":"ack"}',
      'rep1 send 10.0.0.12:68 0201060000000007000000000a00000c0a00000c0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010536040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"request"}',
      'brokkr.dhcp.messages +1 {"type":"nak"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 02010600000000080000800000000000000000000000000000000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010636040a000001ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.12 1000000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000900000000000000000a00000c0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'warn DHCP send to 255.255.255.255:68 failed: EHOSTUNREACH rep1 {"jobId":"job-1"}',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.12 1000000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'warn DHCP send to 255.255.255.255:68 failed: EACCES rep1 {"jobId":"job-1"}',
      'udp1 close',
      'rep1 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t13 a broadcast reply falls back to the :67 socket when no reply socket holds the address', async () => {
    const h = harness({ bindFail: ['67@10.0.0.1'] });
    const started = h.svc.start(JOB);
    await settle();
    h.socket('udp1').emit('message', wire({ type: DISCOVER }), rinfo('0.0.0.0', 68));
    await settle();
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'warn DHCP reply-socket bind failed on eth0 10.0.0.1:67: EADDRINUSE 67@10.0.0.1 {"jobId":"job-1"}',
      'rep1 close',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1000000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'udp1 setBroadcast true',
      'udp1 send 255.255.255.255:68 020106003903f32600000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'udp1 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t14 AF_PACKET send failures fall back to a dgram broadcast through the reply socket set', async () => {
    const h = harness({ packet: { eth0: 'ok' }, ifindex: { eth0: 7 }, packetSendThrow: true });
    const started = h.svc.start(JOB);
    await settle();
    h.packet('eth0').inject(frameOf(wire({ type: DISCOVER, xid: 1 })));
    h.packet('eth0').inject(frameOf(wire({ type: DISCOVER, xid: 2, broadcast: true })));
    await settle();
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 ok',
      'pkt eth0/7 onFrame',
      'info AF_PACKET DHCP transport active on: eth0 {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1000000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'pkt eth0/7 send 7 000b8201fc42 000b8201fc4202000000000708004500024000004000401124a30a0000010a00000a00430044022c9d7d020106000000000100000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'warn DHCP AF_PACKET unicast to 00:0b:82:01:fc:42 failed: ENETDOWN eth0; falling back to dgram broadcast {"jobId":"job-1"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000100000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1000000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'pkt eth0/7 send 7 ffffffffffff ffffffffffff0200000000070800450002400000400040112ead0a000001ffffffff00430044022c2786020106000000000200008000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'warn DHCP AF_PACKET broadcast failed: ENETDOWN eth0; falling back to dgram {"jobId":"job-1"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000200008000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'udp1 close',
      'rep1 close',
      'pkt eth0/7 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t15 with :67 down an AF_PACKET fallback error reaches the frame handler', async () => {
    const h = harness({
      packet: { eth0: 'ok' },
      ifindex: { eth0: 7 },
      packetSendThrow: true,
      bindFail: ['67@0.0.0.0'],
    });
    const started = h.svc.start(JOB);
    await settle();
    h.packet('eth0').inject(frameOf(wire({ type: DISCOVER, xid: 1 })));
    await settle();
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'error DHCP bind failed on 0.0.0.0:67: EADDRINUSE 67@0.0.0.0 {"jobId":"job-1"}',
      'udp1 close',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 ok',
      'pkt eth0/7 onFrame',
      'info AF_PACKET DHCP transport active on: eth0 {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1000000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'pkt eth0/7 send 7 000b8201fc42 000b8201fc4202000000000708004500024000004000401124a30a0000010a00000a00430044022c9d7d020106000000000100000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'warn DHCP AF_PACKET unicast to 00:0b:82:01:fc:42 failed: ENETDOWN eth0; falling back to dgram broadcast {"jobId":"job-1"}',
      'warn DHCP AF_PACKET error on eth0: no dgram socket available for DHCP reply {"jobId":"job-1"}',
      'rep1 close',
      'pkt eth0/7 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t16 AF_PACKET reconcile retries NIC errors, keeps partial-coverage dgram broadcasts, reopens a stale ifindex, closes de-served NICs, disables on addon loss', async () => {
    const h = harness(
      {
        interfaces: [ETH0, ETH1],
        atoms: new Map([
          ['p1', atom()],
          ['p2', eth1Atom()],
        ]),
        packet: { eth0: 'ok', eth1: 'nic' },
        ifindex: { eth0: 7, eth1: 8 },
        liveIfindex: { eth0: 7, eth1: 8 },
      },
      { resolveIfindex: true },
    );
    const started = h.svc.start(JOB);
    await settle();
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 1 }), rinfo('0.0.0.0', 68));
    await tick(1000);
    h.w.packet = { eth0: 'ok', eth1: 'ok' };
    await tick(1000);
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 2 }), rinfo('0.0.0.0', 68));
    h.w.liveIfindex = { eth0: 17, eth1: 8 };
    h.w.ifindex = { eth0: 17, eth1: 8 };
    await tick(1000);
    h.w.packetCloseThrow = true;
    h.w.atoms = new Map([['p1', atom()]]);
    await tick(1000);
    h.w.packetCloseThrow = false;
    h.w.packet = { eth0: 'ok', eth1: 'addon' };
    h.w.atoms = new Map([
      ['p1', atom()],
      ['p2', eth1Atom()],
    ]);
    await tick(1000);
    await tick(1000);
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"},{"interface":"eth1","ip":"172.16.0.1","cidr":"172.16.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 2 subnet(s) across 2 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'rep2 created',
      'rep2 +error',
      'rep2 bind 67@172.16.0.1',
      'rep2 -error',
      'rep2 setBroadcast true',
      'rep2 +error',
      'rep2 +message',
      'info DHCP reply-socket bound on eth1 172.16.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 ok',
      'pkt eth0/7 onFrame',
      'createPacketSocket eth1 nic',
      'warn AF_PACKET socket failed on eth1: ENODEV eth1; will retry next reconcile {"jobId":"job-1"}',
      'info AF_PACKET DHCP transport active on: eth0 {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1000000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000100000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolveIfindex eth0 7',
      'createPacketSocket eth1 nic',
      'warn AF_PACKET socket failed on eth1: ENODEV eth1; will retry next reconcile {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolveIfindex eth0 7',
      'createPacketSocket eth1 ok',
      'pkt eth1/8 onFrame',
      'info AF_PACKET DHCP transport active on: eth1 {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolveIfindex eth0 17',
      'pkt eth0/7 close',
      'resolveIfindex eth1 8',
      'createPacketSocket eth0 ok',
      'pkt eth0/17 onFrame',
      'info AF_PACKET DHCP transport active on: eth0 {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'store loadAll',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"config_change"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'rep2 close',
      'resolveInterfaces',
      'pkt eth1/8 close',
      'log.debug AF_PACKET socket close failed on eth1: EBADF eth1 {"jobId":"job-1"}',
      'resolveIfindex eth0 17',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'store loadAll',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"config_change"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"},{"interface":"eth1","ip":"172.16.0.1","cidr":"172.16.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 2 subnet(s) across 2 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'rep3 created',
      'rep3 +error',
      'rep3 bind 67@172.16.0.1',
      'rep3 -error',
      'rep3 setBroadcast true',
      'rep3 +error',
      'rep3 +message',
      'info DHCP reply-socket bound on eth1 172.16.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolveIfindex eth0 17',
      'createPacketSocket eth1 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolveIfindex eth0 17',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'udp1 close',
      'rep1 close',
      'rep3 close',
      'pkt eth0/17 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t17 a null atom read keeps the engine, a reader error is logged, unchanged atoms skip, a hot-swap seeds declines and hydrates', async () => {
    const h = harness();
    const started = h.svc.start(JOB);
    await settle();
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 1 }), rinfo('0.0.0.0', 68));
    h.socket('udp1').emit(
      'message',
      wire({
        type: DECLINE,
        xid: 2,
        options: [ipOpt(OPT_REQUESTED_IP, '10.0.0.10'), ipOpt(OPT_SERVER_ID, '10.0.0.1')],
      }),
      rinfo('0.0.0.0', 68),
    );
    const atoms = h.w.atoms;
    h.w.atoms = null;
    await tick(1000);
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 3, mac: OTHER_MAC }), rinfo('0.0.0.0', 68));
    h.w.atomsError = 'ETIMEDOUT';
    await tick(1000);
    h.w.atomsError = null;
    h.w.atoms = atoms;
    await tick(1000);
    h.w.atoms = new Map([['p1', atom({ leaseTtlSeconds: 7200 })]]);
    await tick(1000);
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 4, mac: THIRD_MAC }), rinfo('0.0.0.0', 68));
    await settle();
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1000000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000100000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"decline"}',
      'warn DHCP DECLINE from 00:0b:82:01:fc:42 for 10.0.0.10: address marked not available {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'log.debug DHCP reconcile atom step skipped: reader error {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:43 offered AUTHORITATIVE 10.0.0.11 1001000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000300000000000000000a00000b0a00000100000000000b8201fc43000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'warn DHCP reconcile failed: ETIMEDOUT {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'store loadAll',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"config_change"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:44 offered AUTHORITATIVE 10.0.0.12 1004000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000400000000000000000a00000c0a00000100000000000b8201fc44000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400001c203a04000007083b0400000e10ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'udp1 close',
      'rep1 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t18 a hot-swap whose hydrate fails keeps the current engine and retries next poll', async () => {
    const h = harness();
    const started = h.svc.start(JOB);
    await settle();
    h.w.loadAllError = 'EIO';
    h.w.atoms = new Map([['p1', atom({ leaseTtlSeconds: 7200 })]]);
    await tick(1000);
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 1 }), rinfo('0.0.0.0', 68));
    h.w.loadAllError = null;
    await tick(1000);
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 2 }), rinfo('0.0.0.0', 68));
    await settle();
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'store loadAll',
      'error DHCP lease hydrate failed (lease store error (EIO)); will NOT answer until hydrate succeeds, retrying {"jobId":"job-1"}',
      'warn DHCP atom hot-swap: hydrate failed on new engine, keeping current {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1001000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000100000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'store loadAll',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"config_change"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1002000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000200000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400001c203a04000007083b0400000e10ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'udp1 close',
      'rep1 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t19 pool validation drops bad subnets, keeps the engine when all fail with a 60 s latch, latches duplicate relay IPs', async () => {
    const h = harness({ interfaces: [ETH0, ETH1] }, { config: { leaderPollMs: 30_000 } });
    const started = h.svc.start(JOB);
    await settle();
    h.w.atoms = new Map([
      ['p1', atom()],
      ['p2', eth1Atom({ pools: [{ start: '10.9.9.10', end: '10.9.9.20' }] })],
    ]);
    await tick(30_000);
    h.w.atoms = new Map([['p1', atom({ pools: [{ start: '10.9.9.10', end: '10.9.9.20' }] })]]);
    await tick(30_000);
    await tick(30_000);
    await tick(30_000);
    h.w.atoms = new Map([['p1', atom({ pools: [] })]]);
    await tick(30_000);
    h.w.atoms = new Map([
      ['p1', atom()],
      ['r1', relayedAtom(20, '192.0.2.1')],
      ['r2', relayedAtom(30, '192.0.2.1')],
    ]);
    await tick(30_000);
    await tick(30_000);
    h.socket('udp1').emit('message', wire({ type: DISCOVER }), rinfo('0.0.0.0', 68));
    await settle();
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'warn DHCP subnet (pools 10.9.9.10-10.9.9.20) dropped from hot-swap: Invalid DHCP pool: range 10.9.9.10-10.9.9.20 is outside the subnet of server 172.16.0.1/255.255.255.0 {"jobId":"job-1"}',
      'store loadAll',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"config_change"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'warn DHCP subnet (pools 10.9.9.10-10.9.9.20) dropped from hot-swap: Invalid DHCP pool: range 10.9.9.10-10.9.9.20 is outside the subnet of server 10.0.0.1/255.255.255.0 {"jobId":"job-1"}',
      'warn DHCP atom pool validation dropped every subnet; keeping current engine {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'store pruneExpired 1060',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'warn DHCP subnet (pools 10.9.9.10-10.9.9.20) dropped from hot-swap: Invalid DHCP pool: range 10.9.9.10-10.9.9.20 is outside the subnet of server 10.0.0.1/255.255.255.0 {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'warn DHCP subnet (pools 10.9.9.10-10.9.9.20) dropped from hot-swap: Invalid DHCP pool: range 10.9.9.10-10.9.9.20 is outside the subnet of server 10.0.0.1/255.255.255.0 {"jobId":"job-1"}',
      'warn DHCP atom pool validation dropped every subnet; keeping current engine {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'store pruneExpired 1120',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'warn DHCP subnet 10.0.0.1/255.255.255.0 dropped from hot-swap: Invalid DHCP pool: no dynamic range and no reservations — nothing to serve {"jobId":"job-1"}',
      'warn DHCP atom pool validation dropped every subnet; keeping current engine {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'warn DHCP atom config has duplicate relay agent IP 192.0.2.1; keeping current engine {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'store pruneExpired 1180',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1210000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106003903f32600000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'udp1 close',
      'rep1 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t20 all-OFF atoms tear down and advance the fingerprint; an unmapped non-OFF atom re-maps every poll with a latched warning', async () => {
    const h = harness();
    const started = h.svc.start(JOB);
    await settle();
    h.w.atoms = new Map([['p1', atom({ mode: 'OFF' })]]);
    await tick(1000);
    await tick(1000);
    h.w.atoms = new Map([
      [
        'p9',
        atom({
          subnet: '192.168.50.0/24',
          pools: [{ start: '192.168.50.10', end: '192.168.50.20' }],
          routers: [],
          dnsServers: [],
        }),
      ],
    ]);
    await tick(1000);
    await tick(1000);
    h.w.atoms = new Map();
    await tick(1000);
    await tick(1000);
    h.health();
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'publish [] null',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"teardown"}',
      'info DHCP atom config empty/all-OFF: engine torn down, packets dropped {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'rep1 close',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'warn DHCP atom p9: skipping subnet 192.168.50.0/24 — no local interface in CIDR and no relay {"jobId":"job-1"}',
      'publish [] null',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP atom p9: skipping subnet 192.168.50.0/24 — no local interface in CIDR and no relay {"jobId":"job-1"}',
      'publish [] null',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'publish [] null',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'isLeader true',
      'health {"isLeader":true,"hydrated":false,"answering":false,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.1"}}',
      'udp1 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t21 publishes served IPs with relayed CIDRs and refreshes peer DNS and peer server-ids, seeding them across a hot-swap', async () => {
    const h = harness({
      atoms: new Map([
        ['p1', atom()],
        ['r1', relayedAtom(20, '192.0.2.1')],
      ]),
      peerDnsIp: '10.0.0.53',
      peerServerIds: ['10.0.0.2'],
    });
    const started = h.svc.start(JOB);
    await settle();
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 1 }), rinfo('0.0.0.0', 68));
    h.socket('udp1').emit(
      'message',
      wire({
        type: REQUEST,
        xid: 2,
        options: [ipOpt(OPT_REQUESTED_IP, '10.0.0.10'), ipOpt(OPT_SERVER_ID, '10.0.0.2')],
      }),
      rinfo('0.0.0.0', 68),
    );
    h.socket('udp1').emit(
      'message',
      wire({ type: DISCOVER, xid: 3, mac: OTHER_MAC, giaddr: '192.0.2.1' }),
      rinfo('192.0.2.1', 67),
    );
    h.w.peerDnsError = 'EDNS';
    h.w.peerServerIdsError = 'EPEER';
    h.w.atoms = new Map([
      ['p1', atom({ leaseTtlSeconds: 7200 })],
      ['r1', relayedAtom(20, '192.0.2.1')],
    ]);
    await tick(1000);
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 4, mac: THIRD_MAC }), rinfo('0.0.0.0', 68));
    await settle();
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] ["10.20.0.0/24","192.0.2.1/32"]',
      'info DHCP atom hot-swap: rebuilt engine with 2 subnet(s) across 1 interface(s) + 1 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1000000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000100000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"request"}',
      'store put {"ip":"10.0.0.10","mac":"00:0b:82:01:fc:42","hostname":null,"expiresAt":4600}',
      'recordClientLease 00:0b:82:01:fc:42 leased AUTHORITATIVE 10.0.0.10 1000000',
      'brokkr.dhcp.messages +1 {"type":"ack"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000200000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010536040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:43 offered AUTHORITATIVE 10.20.0.10 1000000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'udp1 send 192.0.2.1:67 020106000000000300000000000000000a14000a0a000001c0000201000b8201fc43000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a1400ff03040a14000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'store loadAll',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"config_change"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] ["10.20.0.0/24","192.0.2.1/32"]',
      'info DHCP atom hot-swap: rebuilt engine with 2 subnet(s) across 1 interface(s) + 1 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'warn DHCP peer-DNS-IP refresh failed: EDNS {"jobId":"job-1"}',
      'resolvePeerServerIds job-1',
      'warn DHCP peer-server-id refresh failed: EPEER {"jobId":"job-1"}',
      'store takeRevocations',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:44 offered AUTHORITATIVE 10.0.0.11 1001000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000400000000000000000a00000b0a00000100000000000b8201fc44000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400001c203a04000007083b0400000e10ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'udp1 close',
      'rep1 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t22 zone-ops tuning: absent and unchanged keep cadence, poll and prune changes re-arm timers, a decline change rebuilds', async () => {
    const h = harness({}, { zoneOps: true, config: { leaderPollMs: 1000, pruneIntervalMs: 60_000 } });
    const started = h.svc.start(JOB);
    await settle();
    await tick(1000);
    h.w.zoneOps = { leaderPollMs: 1000, pruneIntervalMs: 60_000, declineBackoffSeconds: 600 };
    await tick(1000);
    h.w.zoneOps = { leaderPollMs: 400, pruneIntervalMs: 700, declineBackoffSeconds: 600 };
    await tick(1000);
    await tick(800);
    h.w.zoneOps = { leaderPollMs: 400, pruneIntervalMs: 700, declineBackoffSeconds: 30 };
    await tick(400);
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readZoneOps job-1 at 1000000',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readZoneOps job-1 at 1001000',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readZoneOps job-1 at 1002000',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readZoneOps job-1 at 1003000',
      'info DHCP runtime tuning changed via zone atom (leaderPollMs=400, pruneIntervalMs=700, declineBackoffSeconds=600) {"jobId":"job-1"}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readZoneOps job-1 at 1003400',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'store pruneExpired 1003.7',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readZoneOps job-1 at 1003800',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readZoneOps job-1 at 1004200',
      'info DHCP runtime tuning changed via zone atom (leaderPollMs=400, pruneIntervalMs=700, declineBackoffSeconds=30) {"jobId":"job-1"}',
      'readAtoms job-1',
      'resolveInterfaces',
      'store loadAll',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"config_change"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'udp1 close',
      'rep1 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t23 a leader drains revocations and prunes on the prune timer, logging both failures; a standby never prunes', async () => {
    const h = harness({}, { config: { pruneIntervalMs: 500 } });
    const started = h.svc.start(JOB);
    await settle();
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 1 }), rinfo('0.0.0.0', 68));
    h.socket('udp1').emit(
      'message',
      wire({
        type: REQUEST,
        xid: 1,
        options: [ipOpt(OPT_REQUESTED_IP, '10.0.0.10'), ipOpt(OPT_SERVER_ID, '10.0.0.1')],
      }),
      rinfo('0.0.0.0', 68),
    );
    await settle();
    h.w.revocations = ['10.0.0.10', '10.0.0.99'];
    await tick(1000);
    h.w.revocationsError = 'EREDIS';
    h.w.pruneError = 'EPRUNE';
    await tick(1000);
    h.w.leader = false;
    await tick(1000);
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"eth0","ip":"10.0.0.1","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.1) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.1',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.1:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket eth0 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10 1000000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000100000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"request"}',
      'store put {"ip":"10.0.0.10","mac":"00:0b:82:01:fc:42","hostname":null,"expiresAt":4600}',
      'recordClientLease 00:0b:82:01:fc:42 leased AUTHORITATIVE 10.0.0.10 1000000',
      'brokkr.dhcp.messages +1 {"type":"ack"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000100000000000000000a00000a0a00000100000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010536040a0000010104ffffff001c040a0000ff03040a00000106040a000001330400000e103a04000003843b0400000708ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'store pruneExpired 1000.5',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'store delete {"ip":"10.0.0.10","mac":"00:0b:82:01:fc:42","hostname":null,"expiresAt":4600}',
      'info DHCP lease 10.0.0.10 revoked by operator request {"jobId":"job-1"}',
      'info DHCP lease 10.0.0.99 revocation requested but no lease was held {"jobId":"job-1"}',
      'isLeader true',
      'store pruneExpired 1001',
      'isLeader true',
      'store pruneExpired 1001.5',
      'warn DHCP lease prune failed: EPRUNE {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'warn DHCP revocation drain failed: EREDIS {"jobId":"job-1"}',
      'isLeader true',
      'store pruneExpired 1002',
      'warn DHCP lease prune failed: EPRUNE {"jobId":"job-1"}',
      'isLeader false',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader false',
      'claimLeadershipIfVacant',
      'isLeader false',
      'info DHCP server lost leadership; now dropping packets (socket stays bound) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'isLeader false',
      'udp1 close',
      'rep1 close',
      'onStop',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t24 server-id: none without interfaces, resolved from the full set before atoms map, refreshed on renumber', async () => {
    const h = harness({ interfaces: [], atoms: new Map(), onStopError: 'redis quit failed' });
    const started = h.svc.start(JOB);
    await settle();
    h.note(`serverId ${JSON.stringify(h.svc.getServerId())}`);
    h.w.interfaces = [iface('lo:1', '10.0.0.9'), ETH0];
    await tick(1000);
    h.note(`serverId ${h.svc.getServerId()}`);
    h.w.atoms = new Map([['p1', atom()]]);
    await tick(1000);
    h.w.interfaces = [iface('eth0', '10.0.0.2')];
    await tick(1000);
    h.note(`serverId ${h.svc.getServerId()}`);
    h.health();
    await h.svc.stop(JOB);
    await started;
    expect(rec.lines).toEqual([
      'meter brokkr-bridge counter brokkr.dhcp.engine_rebuilds "DHCP engine build/hot-swap/teardown events, by reason"',
      'meter brokkr-bridge counter brokkr.dhcp.proxy_refusals "PXE requests refused by the proxy allowlist"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.leases_active "Active (non-expired) in-RAM DHCP leases, by subnet"',
      'meter brokkr-bridge observable-gauge brokkr.dhcp.pool_size "Total allocatable DHCP addresses, by subnet"',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'resolvePrimary {}',
      'warn DHCP server: no interface IPv4 to derive a server-id {"jobId":"job-1"}',
      'info DHCP server starting (atoms-only, hot-standby reconcile loop) {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'resolvePrimary {}',
      'warn DHCP server: no interface IPv4 to derive a server-id {"jobId":"job-1"}',
      'readAtoms job-1',
      'publish [] null',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'resolvePrimary {}',
      'warn DHCP server: no interface IPv4 to derive a server-id {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'serverId ""',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id resolved from primary interface: 10.0.0.1 {"jobId":"job-1"}',
      'readAtoms job-1',
      'log.debug DHCP reconcile atom step skipped: unchanged fingerprint {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'serverId 10.0.0.1',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'readAtoms job-1',
      'resolveInterfaces',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"initial"}',
      'publish [{"interface":"lo:1","ip":"10.0.0.9","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'resolvePrimary {}',
      'info DHCP server-id refreshed: 10.0.0.1 -> 10.0.0.9 {"jobId":"job-1"}',
      'udp1 created',
      'udp1 +message',
      'udp1 +error',
      'udp1 bind 67@0.0.0.0',
      'udp1 -error',
      'udp1 setBroadcast true',
      'udp1 +error',
      'info DHCP listening on 0.0.0.0:67 (serverId 10.0.0.9) {"jobId":"job-1"}',
      'isLeader true',
      'isLeader true',
      'store loadAll',
      'resolveInterfaces',
      'rep1 created',
      'rep1 +error',
      'rep1 bind 67@10.0.0.9',
      'rep1 -error',
      'rep1 setBroadcast true',
      'rep1 +error',
      'rep1 +message',
      'info DHCP reply-socket bound on lo:1 10.0.0.9:67 {"jobId":"job-1"}',
      'resolveInterfaces',
      'createPacketSocket lo:1 addon',
      'info AF_PACKET unavailable (afpacket.node missing); using dgram-only DHCP transport {"jobId":"job-1"}',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'resolveInterfaces',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'info DHCP server-id refreshed: 10.0.0.9 -> 10.0.0.2 {"jobId":"job-1"}',
      'readAtoms job-1',
      'resolveInterfaces',
      'store loadAll',
      'brokkr.dhcp.engine_rebuilds +1 {"reason":"config_change"}',
      'publish [{"interface":"eth0","ip":"10.0.0.2","cidr":"10.0.0.0/24"}] []',
      'info DHCP atom hot-swap: rebuilt engine with 1 subnet(s) across 1 interface(s) + 0 relayed {"jobId":"job-1"}',
      'resolveInterfaces',
      'resolvePrimary {"clientFacingOnly":true}',
      'isLeader true',
      'isLeader true',
      'resolveInterfaces',
      'rep2 created',
      'rep2 +error',
      'rep2 bind 67@10.0.0.2',
      'rep2 -error',
      'rep2 setBroadcast true',
      'rep2 +error',
      'rep2 +message',
      'info DHCP reply-socket bound on eth0 10.0.0.2:67 {"jobId":"job-1"}',
      'rep1 close',
      'resolveInterfaces',
      'resolvePeerDnsIp job-1',
      'resolvePeerServerIds job-1',
      'store takeRevocations',
      'serverId 10.0.0.2',
      'isLeader true',
      'health {"isLeader":true,"hydrated":true,"answering":true,"pxePortBound":false,"claimFailureCount":0,"lastClaimError":null,"hydrateStalledSince":null,"primaryInterface":{"name":"eth0","ip":"10.0.0.2"}}',
      'udp1 close',
      'rep2 close',
      'onStop',
      'warn DHCP server stop hook failed: redis quit failed {"jobId":"job-1"}',
      'info DHCP server stopped {"jobId":"job-1"}',
    ]);
  });

  it('t25 stop clears a pending hydrate retry, and a reconcile still in flight at stop schedules none', async () => {
    const first = harness({ loadAllError: 'ECONNREFUSED' });
    const firstStarted = first.svc.start(JOB);
    await settle();
    await first.svc.stop(JOB);
    await firstStarted;
    const firstMark = rec.lines.length;
    await tick(1000);
    const afterFirst = rec.lines.slice(firstMark);
    const second = harness({ loadAllError: 'ECONNREFUSED' });
    const secondStarted = second.svc.start(JOB);
    await second.svc.stop(JOB);
    await settle();
    await secondStarted;
    const secondMark = rec.lines.length;
    await tick(1000);
    expect([afterFirst, rec.lines.slice(secondMark)]).toEqual([[], []]);
  });

  it('t26 a zone-ops cadence read before the timers exist arms one poll timer at the new cadence', async () => {
    const h = harness(
      { zoneOps: { leaderPollMs: 500, pruneIntervalMs: 60_000, declineBackoffSeconds: 600 } },
      { zoneOps: true },
    );
    const started = h.svc.start(JOB);
    await settle();
    const mark = rec.lines.length;
    await tick(1000);
    const polls = rec.lines.slice(mark).filter((line) => line.startsWith('readAtoms')).length;
    await h.svc.stop(JOB);
    await started;
    expect(polls).toBe(2);
  });

  it('t27 the hydrate-stall warning latches once per stall and re-arms after leadership is lost', async () => {
    const h = harness({ loadAllError: 'ECONNREFUSED' }, { leaderTtlSeconds: 1 });
    const stalls = (): number =>
      rec.lines.filter((line) => line.includes('cannot hydrate; failover is blocked')).length;
    const started = h.svc.start(JOB);
    await settle();
    await tick(2000);
    const firstStall = stalls();
    h.w.leader = false;
    await tick(1000);
    h.w.leader = true;
    await tick(3000);
    const secondStall = stalls();
    await h.svc.stop(JOB);
    await started;
    expect([firstStall, secondStall]).toEqual([1, 2]);
  });

  it('t28 a hot-swap carries the peer DNS IP and peer server-ids into the new engine while their refresh fails', async () => {
    const h = harness({
      atoms: new Map([['p1', atom({ dnsServers: [] })]]),
      peerDnsIp: '10.0.0.53',
      peerServerIds: ['10.0.0.2'],
    });
    const started = h.svc.start(JOB);
    await settle();
    h.w.peerDnsError = 'EDNS';
    h.w.peerServerIdsError = 'EPEER';
    h.w.atoms = new Map([['p1', atom({ dnsServers: [], leaseTtlSeconds: 7200 })]]);
    await tick(1000);
    const mark = rec.lines.length;
    h.socket('udp1').emit('message', wire({ type: DISCOVER, xid: 4, mac: THIRD_MAC }), rinfo('0.0.0.0', 68));
    h.socket('udp1').emit(
      'message',
      wire({
        type: REQUEST,
        xid: 5,
        options: [ipOpt(OPT_REQUESTED_IP, '10.0.0.10'), ipOpt(OPT_SERVER_ID, '10.0.0.2')],
      }),
      rinfo('0.0.0.0', 68),
    );
    await settle();
    const afterSwap = rec.lines.slice(mark);
    await h.svc.stop(JOB);
    await started;
    expect(afterSwap).toEqual([
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"discover"}',
      'recordClientLease 00:0b:82:01:fc:44 offered AUTHORITATIVE 10.0.0.10 1001000',
      'brokkr.dhcp.messages +1 {"type":"offer"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 020106000000000400000000000000000a00000a0a00000100000000000b8201fc44000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010236040a0000010104ffffff001c040a0000ff03040a00000106080a0000010a000035330400001c203a04000007083b0400000e10ff000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      'isLeader true',
      'brokkr.dhcp.messages +1 {"type":"request"}',
      'brokkr.dhcp.messages +1 {"type":"nak"}',
      'rep1 setBroadcast true',
      'rep1 send 255.255.255.255:68 02010600000000050000800000000000000000000000000000000000000b8201fc42000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006382536335010636040a000001ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
    ]);
  });
});

describe('DhcpServerService defaults and fingerprint stability', () => {
  beforeEach(() => {
    rec.lines.length = 0;
    rec.gauges.length = 0;
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('warns about a hydrate stall only after the default 30 s leader TTL', async () => {
    const h = harness({ loadAllError: 'ECONNREFUSED' });
    const started = h.svc.start(JOB);
    await settle();
    const stall = (): number => rec.lines.filter((line) => line.includes('cannot hydrate; failover is blocked')).length;
    await tick(29_750);
    const beforeTtl = stall();
    await tick(1_000);
    const afterTtl = stall();
    await h.svc.stop(JOB);
    await started;
    expect([beforeTtl, afterTtl]).toEqual([0, 1]);
  });

  it('does not rebuild the engine when the interface order changes', async () => {
    const h = harness({ interfaces: [ETH0, ETH1] });
    const started = h.svc.start(JOB);
    await settle();
    const rebuilds = (): number => rec.lines.filter((line) => line.startsWith('brokkr.dhcp.engine_rebuilds')).length;
    const initial = rebuilds();
    h.w.interfaces = [ETH1, ETH0];
    await tick(60_000);
    const reordered = rebuilds();
    await h.svc.stop(JOB);
    await started;
    expect([initial, reordered]).toEqual([1, 1]);
  });
});
