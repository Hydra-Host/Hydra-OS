// Proves relayed DHCP traffic is served only from a configured relay that sent it, direct traffic only from a served
// subnet, and an AF_PACKET broadcast only from the Ethernet address it names. Real engine, pipeline and packet sockets.
import * as dgram from 'node:dgram';

import { afterAll, describe, expect, it, vi } from 'vitest';

import { countSourceDrop } from '../dhcp-engine-helpers.js';
import type { DhcpLogger } from '../dhcp-manager-types.js';
import { DHCPDISCOVER, DHCPINFORM, DHCPREQUEST, OPT_RELAY_AGENT_INFO, OPT_REQUESTED_IP, OPT_SERVER_ID, encodeIp } from '../dhcp-options.js';
import { PacketSocketSet, type PacketSocketView } from '../dhcp-packet-sockets.js';
import { DhcpRequestPipeline } from '../dhcp-request-pipeline.js';
import { DhcpEngine } from '../dhcp-server.js';
import { buildFrame, ipToBuffer, isBroadcastFromOtherMac, parseFrame } from '../l2/frame.js';
import { InMemoryPacketSocket } from '../l2/packet-socket.js';
import { MAGIC_COOKIE, OPTIONS_OFFSET, macToBytes } from '../protocol.js';
import { RateLimitedLog } from '../rate-limited-log.js';
import type { SubnetConfig } from '../subnet.js';
import { iface, request } from './test-factories.js';

vi.mock('../dhcp-engine-helpers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../dhcp-engine-helpers.js')>();
  return { ...actual, countSourceDrop: vi.fn() };
});

const SERVER_ID = '10.0.0.1';
const RELAY = '192.0.2.1';
const MAC = '00:0b:82:01:fc:42';
const OTHER_MAC = '00:0b:82:01:fc:99';
const JOB = 'job-1';

function subnetConfig(overrides: Partial<SubnetConfig> = {}): SubnetConfig {
  return {
    serverId: SERVER_ID,
    rangeStart: '10.0.0.10',
    rangeEnd: '10.0.0.20',
    subnetMask: '255.255.255.0',
    routers: [],
    dnsServers: [],
    dnsSelf: false,
    leaseTtlSeconds: 3600,
    reservations: [],
    excludeIps: [],
    tftpServer: '',
    bootfile: '',
    bootfileByArch: new Map(),
    bootBootfile: '',
    bootServerName: '',
    bootServerAddress: '',
    declineBackoffSeconds: 600,
    dhcpOptions: [],
    ...overrides,
  };
}

const logger = () => ({ warn: vi.fn(), error: vi.fn() });

function engineWith(configs: SubnetConfig[], relayed: SubnetConfig[] = []): DhcpEngine {
  return DhcpEngine.fromSubnets(
    { mode: 'AUTHORITATIVE', networks: [{ interfaceKey: 'eth0', subnets: configs }], relayed },
    () => 1000,
    undefined,
    logger(),
  );
}

const relayedDiscover = (giaddr: string, extra: Parameters<typeof request>[1] = {}) =>
  request(DHCPDISCOVER, { chaddr: MAC, giaddr, ...extra });

describe('a relayed packet', () => {
  it('is dropped when its giaddr lies inside a served subnet that names no relay', () => {
    const engine = engineWith([subnetConfig()]);

    expect(engine.handle(relayedDiscover('10.0.0.50'), SERVER_ID, false, null, '10.0.0.50')).toBeNull();
    expect(engine.leases()).toEqual([]);
  });

  it('is dropped when its source is not the giaddr', () => {
    const engine = engineWith([subnetConfig({ relayAgentIp: RELAY })]);

    expect(engine.handle(relayedDiscover(RELAY), SERVER_ID, false, null, '100.64.5.5')).toBeNull();
    expect(engine.handle(relayedDiscover(RELAY), SERVER_ID, false, null, null)).toBeNull();
  });

  it('is answered to the relay when the configured relay sent it', () => {
    const engine = engineWith([subnetConfig({ relayAgentIp: RELAY })]);

    const offer = engine.handle(relayedDiscover(RELAY), SERVER_ID, false, null, RELAY);

    expect(offer?.yiaddr).toBe('10.0.0.10');
    expect(offer?.target).toEqual({ address: RELAY, port: 67 });
  });

  it('is dropped for an INFORM that names a relay no subnet configures', () => {
    const engine = engineWith([subnetConfig({ relayAgentIp: RELAY })]);
    const inform = request(DHCPINFORM, { chaddr: MAC, giaddr: '10.0.0.50', ciaddr: '10.0.0.50' });

    expect(engine.handle(inform, SERVER_ID, false, null, '10.0.0.50')).toBeNull();
  });

  it('names a link by link selection only through a configured relay', () => {
    const engine = engineWith([subnetConfig({ relayAgentIp: RELAY })]);
    const linkSelection = new Map([[OPT_RELAY_AGENT_INFO, Buffer.concat([Buffer.from([5, 4]), encodeIp('10.0.0.1')])]]);

    expect(engine.selectSubnet(relayedDiscover('198.51.100.7', { options: linkSelection }), null, '198.51.100.7')).toBeNull();
    expect(engine.selectSubnet(relayedDiscover(RELAY, { options: linkSelection }), null, RELAY)).not.toBeNull();
  });

  it('commits no lease through an unconfigured relay', () => {
    const engine = engineWith([subnetConfig({ relayAgentIp: RELAY })]);
    const selecting = request(DHCPREQUEST, {
      chaddr: MAC,
      giaddr: '10.0.0.50',
      options: new Map([
        [OPT_SERVER_ID, encodeIp(SERVER_ID)],
        [OPT_REQUESTED_IP, encodeIp('10.0.0.10')],
      ]),
    });

    expect(engine.handle(selecting, SERVER_ID, false, null, '10.0.0.50')).toBeNull();
    expect(engine.leases()).toEqual([]);
  });
});

describe('screenSource', () => {
  const engine = engineWith([subnetConfig({ relayAgentIp: RELAY })]);

  it.each([
    ['a relay no subnet names', '10.0.0.50', '10.0.0.50', 'relay-not-configured'],
    ['a configured relay from another source', RELAY, '100.64.5.5', 'relay-source-mismatch'],
    ['a configured relay from an unknown source', RELAY, null, 'relay-source-mismatch'],
    ['a direct packet from outside every served subnet', '0.0.0.0', '100.64.5.5', 'source-outside-served'],
    ['a giaddr of 255.255.255.255', '255.255.255.255', '0.0.0.0', 'relay-not-configured'],
  ])('names the drop of %s', (_label, giaddr, source, reason) => {
    expect(engine.screenSource(request(DHCPDISCOVER, { giaddr }), source)).toBe(reason);
  });

  it.each([
    ['a DISCOVER', request(DHCPDISCOVER, { ciaddr: '10.0.0.77' })],
    [
      'a REQUEST that names a server',
      request(DHCPREQUEST, {
        ciaddr: '10.0.0.77',
        options: new Map([
          [OPT_SERVER_ID, encodeIp(SERVER_ID)],
          [OPT_REQUESTED_IP, encodeIp('10.0.0.10')],
        ]),
      }),
    ],
  ])('names the drop of %s that carries a ciaddr', (_label, packet) => {
    expect(engine.screenSource(packet, '10.0.0.77')).toBe('unexpected-ciaddr');
  });

  it('names the drop of an INIT-REBOOT REQUEST that carries a ciaddr', () => {
    const packet = request(DHCPREQUEST, {
      ciaddr: '10.0.0.10',
      options: new Map([[OPT_REQUESTED_IP, encodeIp('10.0.0.10')]]),
    });
    expect(engine.screenSource(packet, '10.0.0.10')).toBe('unexpected-ciaddr');
  });

  it.each([
    ['a renewing REQUEST', request(DHCPREQUEST, { ciaddr: '10.0.0.77' })],
    [
      'a renewing REQUEST that names a server',
      request(DHCPREQUEST, { ciaddr: '10.0.0.77', options: new Map([[OPT_SERVER_ID, encodeIp(SERVER_ID)]]) }),
    ],
    ['an INFORM', request(DHCPINFORM, { ciaddr: '10.0.0.77' })],
  ])('lets %s carry a ciaddr', (_label, packet) => {
    expect(engine.screenSource(packet, '10.0.0.77')).toBeNull();
  });

  it('lets a PXE proxy REQUEST on the PXE port carry a ciaddr and a server identifier', () => {
    const packet = request(DHCPREQUEST, {
      ciaddr: '10.0.0.50',
      options: new Map([
        [OPT_SERVER_ID, encodeIp(SERVER_ID)],
        [OPT_REQUESTED_IP, encodeIp('10.0.0.50')],
      ]),
    });
    expect(engine.screenSource(packet, '10.0.0.50')).toBe('unexpected-ciaddr');
    expect(engine.screenSource(packet, '10.0.0.50', true)).toBeNull();
  });

  it.each([
    ['the configured relay itself', RELAY, RELAY],
    ['a client with no address yet', '0.0.0.0', '0.0.0.0'],
    ['a client inside a served subnet', '0.0.0.0', '10.0.0.77'],
    ['a transport that cannot tell', '0.0.0.0', null],
  ])('lets %s through', (_label, giaddr, source) => {
    expect(engine.screenSource(request(DHCPDISCOVER, { giaddr }), source)).toBeNull();
  });
});

function wire(giaddr: string, chaddr = MAC, ciaddr = '0.0.0.0'): Buffer {
  const head = Buffer.alloc(OPTIONS_OFFSET);
  head[0] = 1;
  head[1] = 1;
  head[2] = 6;
  head.writeUInt32BE(0x1234, 4);
  ipToBuffer(ciaddr).copy(head, 12);
  ipToBuffer(giaddr).copy(head, 24);
  macToBytes(chaddr).copy(head, 28);
  head.writeUInt32BE(MAGIC_COOKIE, 236);
  return Buffer.concat([head, Buffer.from([53, 1, DHCPDISCOVER, 255])]);
}

function wireRequest(ciaddr: string, options: number[]): Buffer {
  const head = Buffer.alloc(OPTIONS_OFFSET);
  head[0] = 1;
  head[1] = 1;
  head[2] = 6;
  head.writeUInt32BE(0x1234, 4);
  ipToBuffer(ciaddr).copy(head, 12);
  macToBytes(MAC).copy(head, 28);
  head.writeUInt32BE(MAGIC_COOKIE, 236);
  return Buffer.concat([head, Buffer.from([53, 1, DHCPREQUEST, ...options, 255])]);
}

describe('DhcpRequestPipeline source screening', () => {
  const udp = dgram.createSocket('udp4');
  afterAll(() => udp.close());

  function setup() {
    const engine = engineWith([subnetConfig({ relayAgentIp: RELAY })]);
    const handle = vi.spyOn(engine, 'handle');
    const log: DhcpLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const state = { nowMs: 1000 };
    const packetSockets: PacketSocketView = {
      size: 0,
      has: () => false,
      get: () => undefined,
      coversAll: () => false,
      localMac: () => Buffer.alloc(6),
    };
    const pipeline = new DhcpRequestPipeline({
      logger: log,
      packetSockets,
      engine: () => engine,
      isLeader: () => true,
      hydrated: () => true,
      serverId: () => SERVER_ID,
      servedNames: () => new Set(),
      nowMs: () => state.nowMs,
      acceptSource: () => true,
      listenSocket: () => null,
      replySockets: () => null,
    });
    const rinfo = (address: string): dgram.RemoteInfo => ({ address, port: 67, family: 'IPv4', size: 300 });
    return { pipeline, handle, log, state, rinfo };
  }

  it('drops a relayed packet from an unconfigured relay and logs giaddr and source', () => {
    const { pipeline, handle, log, rinfo } = setup();

    pipeline.handleMessage(udp, wire('10.0.0.50'), rinfo('10.0.0.50'), JOB, false);

    expect(handle).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('giaddr 10.0.0.50'), expect.anything());
  });

  it('names the source of a relayed packet from an unconfigured relay', () => {
    const { pipeline, log, rinfo } = setup();

    pipeline.handleMessage(udp, wire('10.0.0.50'), rinfo('10.0.0.60'), JOB, false);

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('giaddr 10.0.0.50 from source 10.0.0.60'),
      expect.anything(),
    );
  });

  it('drops a relayed packet whose source is not its giaddr and names both addresses', () => {
    const { pipeline, handle, log, rinfo } = setup();

    pipeline.handleMessage(udp, wire(RELAY), rinfo('100.64.5.5'), JOB, false);

    expect(handle).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringMatching(/source 100\.64\.5\.5 is not the relay agent giaddr 192\.0\.2\.1/),
      expect.anything(),
    );
  });

  it('hands a packet from the configured relay to the engine', () => {
    const { pipeline, handle, log, rinfo } = setup();

    pipeline.handleMessage(udp, wire(RELAY), rinfo(RELAY), JOB, false);

    expect(handle).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('drops a direct packet whose source is outside every served subnet', () => {
    const { pipeline, handle, log, rinfo } = setup();

    pipeline.handleMessage(udp, wire('0.0.0.0'), rinfo('100.64.5.5'), JOB, false);
    pipeline.handleMessage(udp, wire('0.0.0.0'), rinfo('10.0.0.77'), JOB, false);

    expect(handle).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringMatching(/source 100\.64\.5\.5 is outside every served subnet/),
      expect.anything(),
    );
  });

  it('drops a direct DISCOVER that carries a ciaddr and names it', () => {
    const { pipeline, handle, log, rinfo } = setup();

    pipeline.handleMessage(udp, wire('0.0.0.0', MAC, '10.0.0.77'), rinfo('10.0.0.77'), JOB, false);

    expect(handle).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('ciaddr 10.0.0.77 is set'), expect.anything());
  });

  it('drops a direct INIT-REBOOT REQUEST that carries a ciaddr', () => {
    const { pipeline, handle, log, rinfo } = setup();
    const options = [50, 4, 10, 0, 0, 15];

    pipeline.handleMessage(udp, wireRequest('10.0.0.15', options), rinfo('10.0.0.15'), JOB, false);

    expect(handle).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('ciaddr 10.0.0.15 is set'), expect.anything());
  });

  it('screens a PXE proxy REQUEST on the PXE port without the ciaddr rule', () => {
    const { pipeline, handle, log, rinfo } = setup();
    const options = [50, 4, 10, 0, 0, 50, 54, 4, 10, 0, 0, 1];

    pipeline.handleMessage(udp, wireRequest('10.0.0.50', options), rinfo('10.0.0.50'), JOB, true);

    expect(handle).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('lets a renewing REQUEST that names a server reach the engine', () => {
    const { pipeline, handle, log, rinfo } = setup();
    const options = [54, 4, 10, 0, 0, 1];

    pipeline.handleMessage(udp, wireRequest('10.0.0.10', options), rinfo('10.0.0.10'), JOB, false);

    expect(handle).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('dropped'), expect.anything());
  });

  it('counts every drop by reason, whatever the log budget holds back', () => {
    const { pipeline, rinfo } = setup();
    vi.mocked(countSourceDrop).mockClear();

    for (let i = 1; i <= 50; i++) pipeline.handleMessage(udp, wire('0.0.0.0'), rinfo(`100.64.5.${i}`), JOB, false);
    pipeline.handleMessage(udp, wire('10.0.0.50'), rinfo('10.0.0.50'), JOB, false);

    expect(countSourceDrop).toHaveBeenCalledTimes(51);
    expect(countSourceDrop).toHaveBeenCalledWith('source-outside-served');
    expect(countSourceDrop).toHaveBeenLastCalledWith('relay-not-configured');
  });

  it('keeps a log budget for each reason, so a flood of one reason does not hide another', () => {
    const { pipeline, log, rinfo } = setup();

    for (let i = 1; i <= 50; i++) pipeline.handleMessage(udp, wire('0.0.0.0'), rinfo(`100.64.5.${i}`), JOB, false);
    pipeline.handleMessage(udp, wire('10.0.0.50'), rinfo('10.0.0.50'), JOB, false);

    expect(log.warn).toHaveBeenCalledTimes(21);
    expect(log.warn).toHaveBeenLastCalledWith(expect.stringContaining('giaddr 10.0.0.50'), expect.anything());
  });

  it('bounds the log lines of a flood that changes giaddr on every packet', () => {
    const { pipeline, log, rinfo } = setup();

    for (let i = 1; i <= 200; i++) pipeline.handleMessage(udp, wire(`10.0.1.${i}`), rinfo('10.0.0.50'), JOB, false);

    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('logs a repeated drop once per interval and counts the ones it held back', () => {
    const { pipeline, log, state, rinfo } = setup();

    for (let i = 0; i < 5; i++) pipeline.handleMessage(udp, wire('10.0.0.50'), rinfo('10.0.0.50'), JOB, false);
    expect(log.warn).toHaveBeenCalledTimes(1);

    state.nowMs += 61_000;
    pipeline.handleMessage(udp, wire('10.0.0.50'), rinfo('10.0.0.50'), JOB, false);

    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenLastCalledWith(expect.stringContaining('(4 similar held back)'), expect.anything());
  });
});

function frame(
  srcMac: string,
  chaddr: string,
  giaddr = '0.0.0.0',
  dstMac = 'ff:ff:ff:ff:ff:ff',
  dstIp = '255.255.255.255',
): Buffer {
  return buildFrame({
    srcMac: macToBytes(srcMac),
    dstMac: macToBytes(dstMac),
    srcIp: ipToBuffer('0.0.0.0'),
    dstIp: ipToBuffer(dstIp),
    srcPort: 68,
    dstPort: 67,
    payload: wire(giaddr, chaddr),
  });
}

describe('isBroadcastFromOtherMac', () => {
  it.each([
    ['a broadcast from the chaddr it names', frame(MAC, MAC), false],
    ['a broadcast from another Ethernet address', frame(OTHER_MAC, MAC), true],
    ['a relayed broadcast', frame(OTHER_MAC, MAC, RELAY), false],
    ['a limited broadcast in a unicast Ethernet frame', frame(OTHER_MAC, MAC, '0.0.0.0', '02:00:00:00:00:07'), true],
    ['a packet to a unicast IP', frame(OTHER_MAC, MAC, '0.0.0.0', '02:00:00:00:00:07', SERVER_ID), false],
  ])('judges %s', (_label, raw, expected) => {
    expect(isBroadcastFromOtherMac(parseFrame(raw))).toBe(expected);
  });

  it('judges a payload too short to hold a chaddr as not from another Ethernet address', () => {
    const raw = buildFrame({
      srcMac: macToBytes(OTHER_MAC),
      dstMac: macToBytes('ff:ff:ff:ff:ff:ff'),
      srcIp: ipToBuffer('0.0.0.0'),
      dstIp: ipToBuffer('255.255.255.255'),
      srcPort: 68,
      dstPort: 67,
      payload: wire('0.0.0.0').subarray(0, 33),
    });

    expect(isBroadcastFromOtherMac(parseFrame(raw))).toBe(false);
  });

  it('refuses a chaddr whose hardware length is not an Ethernet address', () => {
    const raw = frame(MAC, MAC);
    const parsed = parseFrame(raw);
    parsed.payload[2] = 7;

    expect(isBroadcastFromOtherMac(parsed)).toBe(true);
  });
});

describe('PacketSocketSet Ethernet source check', () => {
  function setup() {
    const log: DhcpLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const socket = new InMemoryPacketSocket(5, Buffer.from([2, 0, 0, 0, 0, 5]));
    const onPayload = vi.fn();
    const state = { nowMs: 1000, answering: true };
    const set = new PacketSocketSet(
      () => ({ kind: 'ok', socket }),
      () => null,
      log,
      onPayload,
      () => state.answering,
      () => state.nowMs,
    );
    set.reconcile(new Set(['eth0']), [iface('eth0', '10.0.0.1')], JOB);
    return { socket, onPayload, log, state };
  }

  it('forwards a direct broadcast sent from the chaddr it names', () => {
    const { socket, onPayload, log } = setup();

    socket.inject({ ifindex: 5, srcMac: Buffer.alloc(6), frame: frame(MAC, MAC) });

    expect(onPayload).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('drops a direct broadcast sent from another Ethernet address and logs it once per interval', () => {
    const { socket, onPayload, log, state } = setup();

    for (let i = 0; i < 3; i++) socket.inject({ ifindex: 5, srcMac: Buffer.alloc(6), frame: frame(OTHER_MAC, MAC) });

    expect(onPayload).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining(`broadcasts on eth0 dropped for an Ethernet source that does not match a 6-byte client hardware address, the latest from ${OTHER_MAC}`),
      expect.anything(),
    );

    state.nowMs += 61_000;
    socket.inject({ ifindex: 5, srcMac: Buffer.alloc(6), frame: frame(OTHER_MAC, MAC) });
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenLastCalledWith(expect.stringContaining('(2 similar held back)'), expect.anything());
  });

  it('forwards a broadcast from another Ethernet address without judging it while not serving', () => {
    const { socket, onPayload, log, state } = setup();
    state.answering = false;
    vi.mocked(countSourceDrop).mockClear();

    socket.inject({ ifindex: 5, srcMac: Buffer.alloc(6), frame: frame(OTHER_MAC, MAC) });

    expect(onPayload).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
    expect(countSourceDrop).not.toHaveBeenCalled();
  });

  it('drops a limited broadcast sent in a unicast Ethernet frame from another Ethernet address', () => {
    const { socket, onPayload } = setup();

    socket.inject({ ifindex: 5, srcMac: Buffer.alloc(6), frame: frame(OTHER_MAC, MAC, '0.0.0.0', '02:00:00:00:00:05') });

    expect(onPayload).not.toHaveBeenCalled();
  });

  it('logs a flood that changes its Ethernet source on every frame once per interval', () => {
    const { socket, log } = setup();

    for (let i = 1; i <= 50; i++) {
      const source = `02:00:00:00:01:${i.toString(16).padStart(2, '0')}`;
      socket.inject({ ifindex: 5, srcMac: Buffer.alloc(6), frame: frame(source, MAC) });
    }

    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('forwards a relayed broadcast whatever its Ethernet source', () => {
    const { socket, onPayload } = setup();

    socket.inject({ ifindex: 5, srcMac: Buffer.alloc(6), frame: frame(OTHER_MAC, MAC, RELAY) });

    expect(onPayload).toHaveBeenCalledTimes(1);
  });
});

describe('RateLimitedLog', () => {
  it('emits a key once per interval and evicts when its key table is full', () => {
    const emit = vi.fn();
    const state = { nowMs: 0 };
    const log = new RateLimitedLog(emit, () => state.nowMs, 1000, 2);

    log.log('a', 'first a');
    log.log('a', 'second a');
    log.log('b', 'first b');
    log.log('c', 'first c');
    log.log('c', 'second c');

    expect(emit.mock.calls.map((call) => call[0])).toEqual(['first a', 'first b', 'first c']);
  });

  it('emits at most its line budget per interval over all keys and counts what it held back', () => {
    const emit = vi.fn();
    const state = { nowMs: 0 };
    const log = new RateLimitedLog(emit, () => state.nowMs, 1000, 256, 3);

    for (let i = 0; i < 10; i++) log.log(`key-${i}`, `line ${i}`);
    expect(emit).toHaveBeenCalledTimes(3);

    state.nowMs += 1001;
    log.log('key-new', 'next window');

    expect(emit).toHaveBeenLastCalledWith('next window (7 from other senders held back)');
  });
});
