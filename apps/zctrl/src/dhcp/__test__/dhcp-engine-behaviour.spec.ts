// Pins DhcpEngine end to end: every reply byte, lease store call, observer call, counter add and log line.
// Each case runs on a fixed clock with a recording logger, observer, store and meter; expected values are literal.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DhcpEngine,
  type DhcpEngineLogger,
  type DhcpReply,
  type IngressInfo,
  countDroppedStandby,
} from '../dhcp-server.js';
import { request } from './test-factories.js';

const recorded = vi.hoisted((): { created: string[]; trace: string[] } => ({ created: [], trace: [] }));

vi.mock('@repo/telemetry', () => ({
  getTelemetryMeter: (meterName: string) => ({
    createCounter: (name: string, options?: { description?: string }) => {
      recorded.created.push(`${meterName} ${name} ${options?.description ?? ''}`);
      return {
        add: (value: number, attrs?: Record<string, unknown>) =>
          void recorded.trace.push(`count ${value} ${JSON.stringify(attrs)}`),
      };
    },
    createObservableGauge: () => ({ addCallback: () => undefined }),
  }),
  emitTelemetryLog: vi.fn(),
  getBullMqTelemetry: () => undefined,
  isTelemetryEnabled: () => false,
  enrichActiveSpan: vi.fn(),
}));

type EngineOptions = Parameters<typeof DhcpEngine.fromSubnets>[0];
type SubnetConfig = EngineOptions['networks'][number]['subnets'][number];
type DhcpMode = EngineOptions['mode'];
type LeaseStore = NonNullable<Parameters<typeof DhcpEngine.fromSubnets>[2]>;
type LeaseRecord = Parameters<LeaseStore['put']>[0];
type PxeObserver = NonNullable<Parameters<typeof DhcpEngine.fromSubnets>[4]>;
type DhcpMessage = Parameters<DhcpEngine['handle']>[0];
type RequestOverrides = NonNullable<Parameters<typeof request>[1]>;

const DISCOVER = 1;
const OFFER = 2;
const REQUEST = 3;
const DECLINE = 4;
const RELEASE = 7;
const INFORM = 8;

const OPT_HOSTNAME = 12;
const OPT_REQUESTED_IP = 50;
const OPT_LEASE_TIME = 51;
const OPT_SERVER_ID = 54;
const OPT_PRL = 55;
const OPT_VENDOR_CLASS = 60;
const OPT_CLIENT_ID = 61;
const OPT_USER_CLASS = 77;
const OPT_RELAY_AGENT_INFO = 82;
const OPT_CLIENT_ARCH = 93;

const SID = '10.0.0.1';
const MAC_A = '00:0b:82:01:fc:42';
const MAC_B = '00:0b:82:01:fc:43';
const MAC_C = '00:0b:82:01:fc:44';
const T0 = 1000;
const PXE_UEFI = 'PXEClient:Arch:00007:UNDI:003016';

const seen = new Set<string>();

function pin(name: string, actual: unknown): void {
  seen.add(name);
  expect(Object.keys(EXPECTED)).toContain(name);
  expect(actual).toEqual(EXPECTED[name]);
}

function ip(value: string): Buffer {
  return Buffer.from(value.split('.').map((part) => Number.parseInt(part, 10)));
}

function opts(...entries: Array<[number, Buffer]>): Map<number, Buffer> {
  return new Map(entries);
}

function msg(type: number | null, overrides: RequestOverrides = {}): DhcpMessage {
  return { ...request(type ?? 0, overrides), messageType: type };
}

function subnet(overrides: Partial<SubnetConfig> = {}): SubnetConfig {
  return {
    serverId: SID,
    rangeStart: '10.0.0.10',
    rangeEnd: '10.0.0.12',
    subnetMask: '255.255.255.0',
    routers: ['10.0.0.1'],
    dnsServers: ['10.0.0.1'],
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

function subnetOn(third: number, overrides: Partial<SubnetConfig> = {}): SubnetConfig {
  const base = `10.0.${third}`;
  return subnet({
    serverId: `${base}.1`,
    rangeStart: `${base}.10`,
    rangeEnd: `${base}.12`,
    routers: [`${base}.1`],
    dnsServers: [`${base}.1`],
    ...overrides,
  });
}

function pxeSubnet(overrides: Partial<SubnetConfig> = {}): SubnetConfig {
  return subnet({
    tftpServer: '10.0.0.1',
    bootfile: 'ipxe-amd64.efi',
    bootfileByArch: new Map([
      [0, 'ipxe-amd64.efi'],
      [7, 'ipxe-amd64.efi'],
      [11, 'ipxe-arm64.efi'],
    ]),
    ...overrides,
  });
}

interface Harness {
  engine: DhcpEngine;
  clock: { now: number };
}

interface SetupOptions {
  mode?: DhcpMode;
  networks?: EngineOptions['networks'];
  relayed?: SubnetConfig[];
  seed?: LeaseRecord[];
  loadError?: Error;
  writeError?: Error;
}

function lease(record: LeaseRecord): string {
  return `${record.ip} ${record.mac} ${JSON.stringify(record.hostname)} ${record.expiresAt}`;
}

function setup(o: SetupOptions = {}): Harness {
  const clock = { now: T0 };
  const trace = recorded.trace;
  const records = new Map<string, LeaseRecord>((o.seed ?? []).map((r) => [r.ip, r]));
  const store: LeaseStore = {
    loadAll: async () => {
      trace.push('store loadAll');
      if (o.loadError !== undefined) throw o.loadError;
      return [...records.values()];
    },
    put: async (record) => {
      trace.push(`store put ${lease(record)}`);
      if (o.writeError !== undefined) throw o.writeError;
      records.set(record.ip, record);
    },
    delete: async (record) => {
      trace.push(`store delete ${lease(record)}`);
      if (o.writeError !== undefined) throw o.writeError;
      records.delete(record.ip);
    },
    pruneExpired: async (now) => {
      trace.push(`store pruneExpired ${now}`);
      return 0;
    },
    takeRevocations: async () => [],
  };
  const logger: DhcpEngineLogger = {
    warn: (message) => void trace.push(`log warn ${message}`),
    error: (message) => void trace.push(`log error ${message}`),
  };
  const observer: PxeObserver = {
    onDecision: (mac, decision, mode) => void trace.push(`observer decision ${mac} ${decision} ${mode}`),
    onClientLease: (mac, outcome, mode, leased) =>
      void trace.push(`observer lease ${mac} ${outcome} ${mode} ${leased}`),
  };
  const engine = DhcpEngine.fromSubnets(
    {
      mode: o.mode ?? 'AUTHORITATIVE',
      networks: o.networks ?? [{ interfaceKey: 'eth0', subnets: [subnet()] }],
      relayed: o.relayed ?? [],
    },
    () => clock.now,
    store,
    logger,
    observer,
  );
  return { engine, clock };
}

function isReply(value: unknown): value is DhcpReply {
  return typeof value === 'object' && value !== null && 'reply' in value && Buffer.isBuffer(value.reply);
}

function ipAt(b: Buffer, offset: number): string {
  return [...b.subarray(offset, offset + 4)].join('.');
}

function trimZeros(b: Buffer): Buffer {
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end -= 1;
  return b.subarray(0, end);
}

function decode(r: DhcpReply): string[] {
  const b = r.reply;
  const options: string[] = [];
  let offset = 240;
  let ended = false;
  while (offset < b.length && !ended) {
    const code = b[offset] ?? 0;
    if (code === 255) {
      ended = true;
      offset += 1;
    } else if (code === 0) {
      options.push('0');
      offset += 1;
    } else {
      const len = b[offset + 1] ?? 0;
      options.push(`${code}:${b.subarray(offset + 2, offset + 2 + len).toString('hex')}`);
      offset += 2 + len;
    }
  }
  const nonZeroTail = [...b.subarray(offset)].filter((x) => x !== 0).length;
  return [
    `reply target=${r.target.address}:${r.target.port} yiaddr=${r.yiaddr} source=${r.sourceIp} nak=${r.isNak} len=${b.length}`,
    `bootp ${b.subarray(0, 12).toString('hex')} ci=${ipAt(b, 12)} yi=${ipAt(b, 16)} si=${ipAt(b, 20)} gi=${ipAt(b, 24)}`,
    `chaddr=${b.subarray(28, 44).toString('hex')} cookie=${b.subarray(236, 240).toString('hex')}`,
    `sname=${JSON.stringify(trimZeros(b.subarray(44, 108)).toString('latin1'))} file=${JSON.stringify(trimZeros(b.subarray(108, 236)).toString('latin1'))}`,
    `options ${options.join(' ')}`,
    `end=${ended} pad=${b.length - offset} nonzero=${nonZeroTail}`,
  ];
}

function clear(): void {
  recorded.trace.length = 0;
}

async function step(run: () => unknown): Promise<string[]> {
  let result: string[];
  try {
    const value = await run();
    result = isReply(value) ? decode(value) : [`result ${value === undefined ? 'void' : JSON.stringify(value)}`];
  } catch (error) {
    result = [`threw ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`];
  }
  await new Promise((resolve) => setImmediate(resolve));
  const captured = [...result, ...recorded.trace];
  clear();
  return captured;
}

async function stepOn(o: SetupOptions, run: (engine: DhcpEngine) => unknown): Promise<string[]> {
  const h = setup(o);
  return step(() => run(h.engine));
}

async function prime(run: () => unknown): Promise<void> {
  await run();
  await new Promise((resolve) => setImmediate(resolve));
  clear();
}

function selecting(mac: string, addr: string, sid = SID, extra: Array<[number, Buffer]> = []): DhcpMessage {
  return msg(REQUEST, {
    chaddr: mac,
    options: opts([OPT_SERVER_ID, ip(sid)], [OPT_REQUESTED_IP, ip(addr)], ...extra),
  });
}

async function acquire(h: Harness, mac: string, addr: string, sid = SID): Promise<void> {
  await prime(() => h.engine.handle(selecting(mac, addr, sid), SID));
}

function blocks(h: Harness): unknown {
  return h.engine.getSubnets().map((s) => [s.cidr, [...s.blockedUntil].map(([k, v]) => [k, String(v)])]);
}

function pxe(type: number, arch: number[], overrides: RequestOverrides = {}): DhcpMessage {
  const extra = overrides.options ?? new Map<number, Buffer>();
  return msg(type, {
    ...overrides,
    options: new Map([
      [OPT_VENDOR_CLASS, Buffer.from(PXE_UEFI, 'ascii')],
      [OPT_CLIENT_ARCH, Buffer.from(arch)],
      ...extra,
    ]),
  });
}

beforeEach(() => {
  clear();
});

afterAll(() => {
  expect([...seen].sort()).toEqual(Object.keys(EXPECTED).sort());
});

describe('telemetry', () => {
  it('creates the message counter once at module load', () => {
    pin('telemetry.created', recorded.created);
  });

  it('counts a standby drop from outside the engine', async () => {
    pin('telemetry.droppedStandby', [await step(() => countDroppedStandby())]);
  });
});

describe('DISCOVER and REQUEST', () => {
  it('offers the first free address', async () => {
    const h = setup();
    pin('discover.offer', [await step(() => h.engine.handle(msg(DISCOVER), SID))]);
  });

  it('acks a selecting request with a hostname', async () => {
    const h = setup();
    pin('request.selecting', [
      await step(() => h.engine.handle(msg(DISCOVER), SID)),
      await step(() =>
        h.engine.handle(selecting(MAC_A, '10.0.0.10', SID, [[OPT_HOSTNAME, Buffer.from('Node-1', 'ascii')]]), SID),
      ),
      await step(() => h.engine.leases()),
    ]);
  });

  it('ignores a selecting request for another server', async () => {
    const h = setup();
    pin('request.selecting.otherServer', [
      await step(() => h.engine.handle(selecting(MAC_A, '10.0.0.10', '10.0.0.99'), SID)),
    ]);
  });

  it('acks a selecting request addressed to a peer', async () => {
    const h = setup();
    h.engine.setPeerServerIds(new Set(['10.0.0.2']));
    pin('request.selecting.peer', [
      await step(() => [...h.engine.getPeerServerIds()]),
      await step(() => h.engine.handle(selecting(MAC_A, '10.0.0.10', '10.0.0.2'), SID)),
    ]);
  });

  it('acks a selecting request addressed to a secondary subnet server id', async () => {
    const h = setup({ networks: [{ interfaceKey: 'eth0', subnets: [subnet(), subnetOn(1)] }] });
    pin('request.selecting.secondary', [
      await step(() => h.engine.handle(selecting(MAC_A, '10.0.1.10', '10.0.1.1'), SID)),
    ]);
  });

  it('naks a selecting request outside every subnet', async () => {
    const h = setup();
    pin('request.selecting.outside', [await step(() => h.engine.handle(selecting(MAC_A, '192.168.5.5'), SID))]);
  });

  it('naks a selecting request on the subnet but outside the pool', async () => {
    const h = setup({ networks: [{ interfaceKey: 'eth0', subnets: [subnetOn(1)] }] });
    pin('request.selecting.outsidePool', [
      await step(() => h.engine.handle(selecting(MAC_A, '10.0.1.50', '10.0.1.1'), SID)),
    ]);
  });

  it('naks a selecting request for an address leased to another client', async () => {
    const h = setup();
    await acquire(h, MAC_B, '10.0.0.10');
    pin('request.selecting.leased', [await step(() => h.engine.handle(selecting(MAC_A, '10.0.0.10'), SID))]);
  });

  it('acks an init-reboot for the held address', async () => {
    const h = setup();
    await acquire(h, MAC_A, '10.0.0.10');
    h.clock.now = T0 + 100;
    pin('request.initReboot', [
      await step(() => h.engine.handle(msg(REQUEST, { options: opts([OPT_REQUESTED_IP, ip('10.0.0.10')]) }), SID)),
    ]);
  });

  it('handles the init-reboot rejection paths', async () => {
    const h = setup();
    await acquire(h, MAC_B, '10.0.0.10');
    await acquire(h, MAC_A, '10.0.0.11');
    const initReboot = (mac: string, addr: string) =>
      h.engine.handle(msg(REQUEST, { chaddr: mac, options: opts([OPT_REQUESTED_IP, ip(addr)]) }), SID);
    pin('request.initReboot.rejections', [
      await step(() => initReboot(MAC_C, '10.0.0.12')),
      await step(() => initReboot(MAC_A, '192.168.5.5')),
      await step(() => initReboot(MAC_A, '10.0.0.50')),
      await step(() => initReboot(MAC_A, '10.0.0.10')),
      await step(() => initReboot(MAC_A, '10.0.0.12')),
    ]);
  });

  it('acks renewing and rebinding requests', async () => {
    const h = setup();
    await acquire(h, MAC_A, '10.0.0.10');
    h.clock.now = T0 + 1800;
    pin('request.renewRebind', [
      await step(() => h.engine.handle(msg(REQUEST, { ciaddr: '10.0.0.10' }), SID)),
      await step(() => h.engine.handle(msg(REQUEST, { ciaddr: '10.0.0.10', flags: 0x8000, broadcast: true }), SID)),
    ]);
  });

  it('handles the renewing rejection paths', async () => {
    const h = setup({
      seed: [{ ip: '10.0.0.50', mac: MAC_C, hostname: null, expiresAt: T0 + 500 }],
      networks: [{ interfaceKey: 'eth0', subnets: [subnet({ excludeIps: ['10.0.0.12'] })] }],
    });
    await prime(() => h.engine.hydrate());
    await acquire(h, MAC_B, '10.0.0.10');
    const renew = (mac: string, ciaddr: string) => h.engine.handle(msg(REQUEST, { chaddr: mac, ciaddr }), SID);
    pin('request.renew.rejections', [
      await step(() => renew(MAC_A, '0.0.0.0')),
      await step(() => renew(MAC_A, '192.168.5.5')),
      await step(() => renew(MAC_A, '10.0.0.60')),
      await step(() => renew(MAC_A, '10.0.0.10')),
      await step(() => renew(MAC_A, '10.0.0.12')),
      await step(() => renew(MAC_C, '10.0.0.50')),
    ]);
  });

  it('naks a renewal of a blocked or excluded out-of-pool binding', async () => {
    const h = setup({
      seed: [
        { ip: '10.0.0.50', mac: MAC_C, hostname: null, expiresAt: T0 + 500 },
        { ip: '10.0.0.11', mac: MAC_A, hostname: null, expiresAt: T0 + 500 },
      ],
      networks: [{ interfaceKey: 'eth0', subnets: [subnet({ excludeIps: ['10.0.0.50'] })] }],
    });
    await prime(() => h.engine.hydrate());
    h.engine.getSubnets()[0]?.blockedUntil.set('10.0.0.11', T0 + 60);
    const renew = (mac: string, ciaddr: string) => h.engine.handle(msg(REQUEST, { chaddr: mac, ciaddr }), SID);
    pin('request.renew.blockedExcluded', [
      await step(() => renew(MAC_C, '10.0.0.50')),
      await step(() => renew(MAC_A, '10.0.0.11')),
    ]);
  });

  it('clamps the requested lease time', async () => {
    const h = setup();
    const withLease = (mac: string, addr: string, lease: Buffer) =>
      h.engine.handle(selecting(mac, addr, SID, [[OPT_LEASE_TIME, lease]]), SID);
    pin('request.leaseTime', [
      await step(() => withLease(MAC_A, '10.0.0.10', Buffer.from([0, 0, 0, 60]))),
      await step(() => withLease(MAC_B, '10.0.0.11', Buffer.from([0, 1, 0x86, 0x9f]))),
      await step(() => withLease(MAC_C, '10.0.0.12', Buffer.from([0, 0, 1]))),
    ]);
  });

  it('keeps the expiry on a re-DISCOVER and reclaims a blocked prior address', async () => {
    const h = setup();
    await acquire(h, MAC_A, '10.0.0.10');
    h.clock.now = T0 + 1000;
    pin('discover.rediscover', [
      await step(() => h.engine.handle(msg(DISCOVER), SID)),
      await step(() => h.engine.getSubnets()[0]?.blockedUntil.set('10.0.0.10', T0 + 5000).size),
      await step(() => h.engine.handle(msg(DISCOVER), SID)),
      await step(() => h.engine.leases()),
    ]);
  });

  it('evicts a lease held in another subnet', async () => {
    const h = setup({ networks: [{ interfaceKey: 'eth0', subnets: [subnet(), subnetOn(1)] }] });
    await acquire(h, MAC_A, '10.0.0.10');
    pin('request.crossSubnet', [
      await step(() => h.engine.handle(selecting(MAC_A, '10.0.1.10', '10.0.1.1'), SID)),
      await step(() => h.engine.leases()),
    ]);
  });
});

describe('INFORM, DECLINE and RELEASE', () => {
  it('acks INFORM with and without ciaddr', async () => {
    const h = setup();
    pin('inform', [
      await step(() => h.engine.handle(msg(INFORM, { ciaddr: '10.0.0.50' }), SID)),
      await step(() => h.engine.handle(msg(INFORM), SID)),
      await step(() => h.engine.handle(msg(INFORM, { ciaddr: '192.168.5.5' }), SID)),
      await stepOn({ networks: [] }, (e) => e.handle(msg(INFORM), SID)),
    ]);
  });

  it('declines an address and blocks it', async () => {
    const h = setup();
    await acquire(h, MAC_A, '10.0.0.10');
    pin('decline', [
      await step(() =>
        h.engine.handle(
          msg(DECLINE, { options: opts([OPT_SERVER_ID, ip(SID)], [OPT_REQUESTED_IP, ip('10.0.0.10')]) }),
          SID,
        ),
      ),
      await step(() => blocks(h)),
      await step(() => h.engine.handle(msg(DISCOVER, { chaddr: MAC_B }), SID)),
    ]);
  });

  it('handles the decline variants', async () => {
    const h = setup();
    await acquire(h, MAC_A, '10.0.0.10');
    await acquire(h, MAC_B, '10.0.0.11');
    pin('decline.variants', [
      await step(() =>
        h.engine.handle(
          msg(DECLINE, { options: opts([OPT_SERVER_ID, ip('10.0.0.99')], [OPT_REQUESTED_IP, ip('10.0.0.10')]) }),
          SID,
        ),
      ),
      await step(() =>
        h.engine.handle(msg(DECLINE, { chaddr: MAC_C, options: opts([OPT_REQUESTED_IP, ip('10.0.0.12')]) }), SID),
      ),
      await step(() => h.engine.handle(msg(DECLINE, { chaddr: MAC_C }), SID)),
      await step(() => h.engine.handle(msg(DECLINE, { chaddr: MAC_B }), SID)),
      await step(() =>
        h.engine.handle(msg(DECLINE, { chaddr: MAC_C, options: opts([OPT_REQUESTED_IP, ip('192.168.5.5')]) }), SID),
      ),
      await step(() => blocks(h)),
      await step(() => h.engine.leases()),
    ]);
  });

  it('decline with a zero backoff blocks forever', async () => {
    const h = setup({ networks: [{ interfaceKey: 'eth0', subnets: [subnet({ declineBackoffSeconds: 0 })] }] });
    pin('decline.permanent', [
      await step(() => h.engine.handle(msg(DECLINE, { options: opts([OPT_REQUESTED_IP, ip('10.0.0.10')]) }), SID)),
      await step(() => blocks(h)),
    ]);
  });

  it('releases a lease and keeps the binding', async () => {
    const h = setup();
    await acquire(h, MAC_A, '10.0.0.10');
    const release = (mac: string, ciaddr: string, options: Map<number, Buffer>) =>
      h.engine.handle(msg(RELEASE, { chaddr: mac, ciaddr, options }), SID);
    pin('release', [
      await step(() => release(MAC_A, '10.0.0.10', opts())),
      await step(() => release(MAC_A, '10.0.0.10', opts([OPT_SERVER_ID, ip('10.0.0.99')]))),
      await step(() => release(MAC_A, '10.0.0.11', opts([OPT_SERVER_ID, ip(SID)]))),
      await step(() => release(MAC_C, '10.0.0.10', opts([OPT_SERVER_ID, ip(SID)]))),
      await step(() => release(MAC_A, '10.0.0.10', opts([OPT_SERVER_ID, ip(SID)]))),
      await step(() => h.engine.leases()),
      await step(() => release(MAC_A, '0.0.0.0', opts([OPT_SERVER_ID, ip(SID)]))),
      await step(() => h.engine.handle(msg(DISCOVER), SID)),
    ]);
  });
});

describe('subnet selection', () => {
  function multi(): Harness {
    return setup({
      networks: [
        { interfaceKey: 'eth0', subnets: [subnet({ rangeEnd: '10.0.0.10' }), subnetOn(1)] },
        { interfaceKey: 'eth1', subnets: [subnetOn(2)] },
      ],
      relayed: [
        subnetOn(5, { serverId: '' }),
        subnetOn(6, { serverId: '', relayAgentIp: '10.9.9.9' }),
        subnetOn(7, { serverId: '', relayAgentIp: '10.7.0.1' }),
      ],
    });
  }

  it('selects by giaddr, ciaddr, requested IP and ingress', async () => {
    const h = multi();
    const eth0: IngressInfo = { ifindex: 2, ifname: 'eth0' };
    const eth1: IngressInfo = { ifindex: 3, ifname: 'eth1' };
    const other: IngressInfo = { ifindex: 9, ifname: 'eth9' };
    const select = (m: DhcpMessage, ingress: IngressInfo | null) => h.engine.selectSubnet(m, ingress)?.cidr ?? null;
    pin('select.table', [
      await step(() => h.engine.getSubnets().map((s) => s.cidr)),
      await step(() => select(msg(DISCOVER, { giaddr: '10.9.9.9' }), null)),
      await step(() => select(msg(DISCOVER, { giaddr: '10.0.5.1' }), null)),
      await step(() => select(msg(DISCOVER, { giaddr: '10.7.0.1' }), null)),
      await step(() => select(msg(DISCOVER, { giaddr: '10.0.6.1' }), null)),
      await step(() => select(msg(DISCOVER, { giaddr: '10.8.0.1' }), null)),
      await step(() => select(msg(DISCOVER, { giaddr: '10.0.0.254' }), null)),
      await step(() => select(msg(DISCOVER, { giaddr: '255.255.255.255' }), null)),
      await step(() => select(msg(DISCOVER, { giaddr: '10.9.9.9', ciaddr: '10.0.1.20' }), null)),
      await step(() => select(msg(REQUEST, { ciaddr: '10.0.1.20' }), eth1)),
      await step(() => select(msg(REQUEST, { ciaddr: '192.168.5.5' }), eth0)),
      await step(() => select(msg(REQUEST, { options: opts([OPT_REQUESTED_IP, ip('10.0.2.20')]) }), eth0)),
      await step(() => select(msg(DISCOVER), eth1)),
      await step(() => select(msg(DISCOVER), eth0)),
      await step(() => select(msg(DISCOVER), other)),
      await step(() => select(msg(DISCOVER), null)),
    ]);
  });

  it('allocates across a shared network and prefers an existing binding', async () => {
    const h = multi();
    const eth0: IngressInfo = { ifindex: 2, ifname: 'eth0' };
    await acquire(h, MAC_B, '10.0.0.10');
    pin('select.shared', [
      await step(() => h.engine.selectSubnet(msg(DISCOVER), eth0)?.cidr ?? null),
      await step(() => h.engine.handle(msg(DISCOVER), SID, false, eth0)),
      await step(() => h.engine.selectSubnet(msg(DISCOVER, { chaddr: MAC_B }), eth0)?.cidr ?? null),
      await step(() => h.engine.handle(msg(DISCOVER, { chaddr: MAC_B }), SID, false, eth0)),
    ]);
  });

  it('prefers a reserved subnet in the group', async () => {
    const h = setup({
      networks: [
        {
          interfaceKey: 'eth0',
          subnets: [subnet(), subnetOn(1, { reservations: [{ mac: MAC_A, ip: '10.0.1.40' }] })],
        },
      ],
    });
    pin('select.reserved', [await step(() => h.engine.handle(msg(DISCOVER), SID, false, null))]);
  });

  it('drops a DISCOVER when the group is exhausted', async () => {
    const h = setup({ networks: [{ interfaceKey: 'eth0', subnets: [subnet({ rangeEnd: '10.0.0.10' })] }] });
    await acquire(h, MAC_B, '10.0.0.10');
    pin('select.exhausted', [
      await step(() => h.engine.selectSubnet(msg(DISCOVER), null)?.cidr ?? null),
      await step(() => h.engine.handle(msg(DISCOVER), SID)),
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 7]), SID)),
      await stepOn({ networks: [] }, (e) => e.handle(pxe(DISCOVER, [0, 7]), SID)),
    ]);
  });

  it('answers relayed requests to the relay', async () => {
    const h = multi();
    pin('select.relayed', [
      await step(() => h.engine.handle(msg(DISCOVER, { giaddr: '10.0.5.1', hops: 1 }), SID)),
      await step(() => h.engine.handle(msg(INFORM, { giaddr: '255.255.255.255' }), SID)),
      await step(() => h.engine.handle(selecting(MAC_B, '10.0.5.11', SID, []), SID)),
      await step(() =>
        h.engine.handle(
          msg(REQUEST, {
            giaddr: '10.0.5.1',
            options: opts([OPT_SERVER_ID, ip(SID)], [OPT_REQUESTED_IP, ip('10.0.5.10')]),
          }),
          SID,
        ),
      ),
      await step(() =>
        h.engine.handle(
          msg(REQUEST, {
            giaddr: '10.8.0.1',
            options: opts([OPT_SERVER_ID, ip(SID)], [OPT_REQUESTED_IP, ip('10.0.5.10')]),
          }),
          SID,
        ),
      ),
    ]);
  });
});

describe('PXE', () => {
  it('serves PXE and non-PXE clients on the authoritative path', async () => {
    const h = setup({
      networks: [
        {
          interfaceKey: 'eth0',
          subnets: [
            pxeSubnet({
              reservations: [
                {
                  mac: MAC_C,
                  ip: '10.0.0.20',
                  bootfile: 'snp-amd64.efi',
                  bootfileByArch: new Map([[7, 'snp-amd64.efi']]),
                },
              ],
            }),
          ],
        },
      ],
    });
    pin('pxe.authoritative', [
      await step(() => h.engine.servesPxeBoot()),
      await step(() => h.engine.handle(msg(DISCOVER, { chaddr: MAC_B }), SID)),
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 7]), SID)),
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 11], { chaddr: MAC_B }), SID)),
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 7], { chaddr: MAC_C }), SID)),
      await step(() =>
        h.engine.handle(
          msg(DISCOVER, { chaddr: MAC_B, options: opts([OPT_VENDOR_CLASS, Buffer.from('PXEClient', 'ascii')]) }),
          SID,
        ),
      ),
      await step(() =>
        h.engine.handle(pxe(REQUEST, [0, 7], { options: opts([OPT_USER_CLASS, Buffer.from('iPXE', 'ascii')]) }), SID),
      ),
      await step(() => h.engine.handle(pxe(REQUEST, [0, 7], { ciaddr: '10.0.0.10' }), SID)),
      await step(() =>
        h.engine.handle(
          pxe(DISCOVER, [0, 7], { chaddr: '00:0b:82:01:fc:47', options: opts([OPT_USER_CLASS, Buffer.from('iPXE')]) }),
          SID,
        ),
      ),
    ]);
  });

  it('warns once per MAC for a legacy BIOS client', async () => {
    const h = setup({ networks: [{ interfaceKey: 'eth0', subnets: [pxeSubnet()] }] });
    pin('pxe.legacyBios', [
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 0]), SID)),
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 2]), SID)),
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 7]), SID)),
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 0]), SID)),
    ]);
  });

  it('places boot fields by the parameter request list', async () => {
    const boot = { bootBootfile: 'boot.efi', bootServerName: 'tftp.lab', bootServerAddress: '10.0.0.7' };
    const h = setup({ networks: [{ interfaceKey: 'eth0', subnets: [subnet(boot)] }] });
    pin('pxe.bootFields', [
      await step(() => h.engine.handle(msg(DISCOVER), SID)),
      await step(() =>
        h.engine.handle(msg(DISCOVER, { chaddr: MAC_B, options: opts([OPT_PRL, Buffer.from([1, 66, 67])]) }), SID),
      ),
      await step(() =>
        h.engine.handle(msg(DISCOVER, { chaddr: MAC_C, options: opts([OPT_USER_CLASS, Buffer.from('iPXE')]) }), SID),
      ),
      await step(() => h.engine.handle(msg(INFORM, { ciaddr: '10.0.0.50' }), SID)),
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 7], { chaddr: MAC_C }), SID)),
    ]);
  });

  it('answers on the PXE port', async () => {
    const h = setup({
      networks: [{ interfaceKey: 'eth0', subnets: [pxeSubnet({ proxyAllowedMacs: new Set<string>() })] }],
    });
    pin('pxe.port', [
      await step(() => h.engine.handle(pxe(REQUEST, [0, 7]), SID, true)),
      await step(() => h.engine.handle(pxe(INFORM, [0, 7]), SID, true)),
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 7]), SID, true)),
      await step(() => h.engine.handle(msg(REQUEST), SID, true)),
      await stepOn({ networks: [] }, (e) => e.handle(pxe(REQUEST, [0, 7]), SID, true)),
      await stepOn(
        {
          networks: [
            { interfaceKey: 'eth0', subnets: [pxeSubnet({ mode: 'PROXY', proxyAllowedMacs: new Set([MAC_B]) })] },
          ],
        },
        (e) => e.handle(pxe(REQUEST, [0, 7]), SID, true),
      ),
      await stepOn({ mode: 'PROXY', networks: [] }, (e) => e.handle(pxe(INFORM, [0, 7]), SID, true)),
    ]);
  });

  it('answers in proxy mode', async () => {
    const h = setup({ mode: 'PROXY', networks: [{ interfaceKey: 'eth0', subnets: [pxeSubnet()] }] });
    pin('pxe.proxy', [
      await step(() => h.engine.servesPxeBoot()),
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 7]), SID)),
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 11], { giaddr: '10.0.0.254' }), SID)),
      await step(() => h.engine.handle(msg(DISCOVER), SID)),
      await step(() => h.engine.handle(pxe(REQUEST, [0, 7]), SID)),
      await step(() => h.engine.handle(pxe(REQUEST, [0, 7]), SID, true)),
      await step(() => h.engine.handle(pxe(INFORM, [0, 7], { ciaddr: '10.0.0.50' }), SID, true)),
      await step(() =>
        h.engine.handle(pxe(DISCOVER, [0, 7], { options: opts([OPT_USER_CLASS, Buffer.from('iPXE')]) }), SID),
      ),
      await step(() => h.engine.handle(pxe(DECLINE, [0, 7]), SID)),
      await step(() => h.engine.leases()),
    ]);
  });

  it('applies the proxy MAC allow-list', async () => {
    const proxy = (allowed: Set<string> | undefined, overrides: Partial<SubnetConfig> = {}): SetupOptions => ({
      mode: 'PROXY',
      networks: [{ interfaceKey: 'eth0', subnets: [pxeSubnet({ proxyAllowedMacs: allowed, ...overrides })] }],
    });
    const h = setup(proxy(new Set([MAC_A])));
    pin('pxe.allowList', [
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 7]), SID)),
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 7], { chaddr: MAC_B }), SID)),
      await stepOn(proxy(new Set<string>()), (e) => e.handle(pxe(DISCOVER, [0, 7]), SID)),
      await stepOn(proxy(undefined), (e) => e.handle(pxe(DISCOVER, [0, 7], { chaddr: MAC_C }), SID)),
      await stepOn(
        proxy(new Set([MAC_A]), { tftpServer: '', bootfile: '', bootfileByArch: new Map(), serverId: '' }),
        (e) => e.handle(pxe(DISCOVER, [0, 7]), '10.0.0.3'),
      ),
      await stepOn({ mode: 'PROXY', networks: [] }, (e) => e.handle(pxe(DISCOVER, [0, 7]), SID)),
    ]);
  });

  it('dispatches on a per-subnet proxy mode', async () => {
    const h = setup({
      networks: [
        { interfaceKey: 'eth0', subnets: [subnet({ rangeEnd: '10.0.0.10' })] },
        {
          interfaceKey: 'eth1',
          subnets: [pxeSubnet({ mode: 'PROXY', serverId: '10.0.1.1', rangeStart: '', rangeEnd: '' })],
        },
      ],
    });
    const eth1: IngressInfo = { ifindex: 3, ifname: 'eth1' };
    pin('pxe.perSubnetMode', [
      await step(() => h.engine.servesPxeBoot()),
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 7]), SID, false, eth1)),
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 7]), SID, false, null)),
      await stepOn({}, (e) => e.servesPxeBoot()),
    ]);
  });
});

describe('operator options and resolvers', () => {
  it('merges operator options by the parameter request list', async () => {
    const dhcpOptions = [
      { code: 6, value: ip('8.8.8.8'), force: false },
      { code: 15, value: Buffer.from('lab', 'ascii'), force: false },
      { code: 42, value: ip('10.0.0.123'), force: true },
    ];
    const h = setup({ networks: [{ interfaceKey: 'eth0', subnets: [subnet({ dhcpOptions })] }] });
    pin('options.operator', [
      await step(() => h.engine.handle(msg(DISCOVER, { options: opts([OPT_PRL, Buffer.from([1, 3, 6])]) }), SID)),
      await step(() => h.engine.handle(msg(DISCOVER, { chaddr: MAC_B }), SID)),
      await step(() =>
        h.engine.handle(msg(INFORM, { ciaddr: '10.0.0.50', options: opts([OPT_PRL, Buffer.from([15])]) }), SID),
      ),
    ]);
  });

  it('lists self and peer DNS resolvers', async () => {
    const h = setup({ networks: [{ interfaceKey: 'eth0', subnets: [subnet({ dnsServers: [], dnsSelf: true })] }] });
    const inform = () => h.engine.handle(msg(INFORM), SID);
    const peers: Array<string | null> = [null, '10.0.0.2', '10.9.0.2', SID, '0.0.0.0', '10.0.0.255'];
    const steps: unknown[] = [];
    for (const peer of peers) {
      h.engine.setPeerDnsIp(peer);
      steps.push(await step(() => h.engine.getPeerDnsIp()));
      steps.push(await step(inform));
    }
    const empty = setup({
      networks: [{ interfaceKey: 'eth0', subnets: [subnet({ dnsServers: [], dnsSelf: true, serverId: '' })] }],
    });
    steps.push(await step(() => empty.engine.handle(msg(INFORM), '0.0.0.0')));
    steps.push(await step(() => empty.engine.handle(msg(INFORM), 'not-an-ip')));
    pin('options.dns', steps);
  });
});

describe('peer and standby state', () => {
  it('stops writing while writes are disabled', async () => {
    const h = setup();
    h.engine.setWritesEnabled(false);
    pin('standby.writesDisabled', [
      await step(() => h.engine.handle(selecting(MAC_A, '10.0.0.10'), SID)),
      await step(() =>
        h.engine.handle(msg(RELEASE, { ciaddr: '10.0.0.10', options: opts([OPT_SERVER_ID, ip(SID)]) }), SID),
      ),
      await step(() => h.engine.pruneLeases()),
      await step(() => h.engine.revokeLease('10.0.0.10')),
      await step(() => h.engine.leases()),
    ]);
    h.engine.setWritesEnabled(true);
    h.clock.now = T0 + 42;
    pin('standby.writesEnabled', [await step(() => h.engine.pruneLeases())]);
  });

  it('seeds decline backoffs from the previous engine', async () => {
    const previous = setup({ networks: [{ interfaceKey: 'eth0', subnets: [subnet(), subnetOn(1)] }] });
    await prime(() =>
      previous.engine.handle(msg(DECLINE, { options: opts([OPT_REQUESTED_IP, ip('10.0.0.10')]) }), SID),
    );
    previous.clock.now = T0 + 100;
    await prime(() =>
      previous.engine.handle(msg(DECLINE, { options: opts([OPT_REQUESTED_IP, ip('10.0.1.11')]) }), SID),
    );
    const next = setup({
      networks: [{ interfaceKey: 'eth0', subnets: [subnet({ rangeEnd: '10.0.0.20' }), subnet(), subnetOn(2)] }],
    });
    next.engine.getSubnets()[0]?.blockedUntil.set('10.0.0.10', T0 + 9000);
    pin('standby.seedDeclines', [
      await step(() => next.engine.seedDeclinesFrom(previous.engine)),
      await step(() => blocks(next)),
      await step(() => next.engine.handle(msg(DISCOVER), SID)),
    ]);
  });

  it('revokes and resets lease state', async () => {
    const h = setup();
    await acquire(h, MAC_A, '10.0.0.10');
    await acquire(h, MAC_B, '10.0.0.11');
    await prime(() =>
      h.engine.handle(msg(DECLINE, { chaddr: MAC_C, options: opts([OPT_REQUESTED_IP, ip('10.0.0.12')]) }), SID),
    );
    pin('standby.revokeReset', [
      await step(() => h.engine.revokeLease('10.0.0.10')),
      await step(() => h.engine.revokeLease('10.0.0.99')),
      await step(() => h.engine.leases()),
      await step(() => h.engine.resetLeaseState()),
      await step(() => h.engine.leases()),
      await step(() => blocks(h)),
    ]);
  });

  it('hydrates from the lease store', async () => {
    const h = setup({
      networks: [{ interfaceKey: 'eth0', subnets: [subnet(), subnetOn(1)] }],
      seed: [
        { ip: '10.0.0.10', mac: MAC_A, hostname: 'a', expiresAt: T0 + 100 },
        { ip: '10.0.1.11', mac: MAC_B, hostname: null, expiresAt: T0 - 1 },
        { ip: '192.168.5.5', mac: MAC_C, hostname: null, expiresAt: T0 + 100 },
      ],
    });
    await prime(() => h.engine.handle(msg(DECLINE, { options: opts([OPT_REQUESTED_IP, ip('10.0.0.12')]) }), SID));
    pin('hydrate.ok', [
      await step(() => h.engine.hydrate()),
      await step(() => h.engine.leases()),
      await step(() => blocks(h)),
    ]);
  });

  it('reports hydrate failures', async () => {
    const notBound = new Error('cache');
    notBound.name = 'DhcpLeaseCacheNotBoundError';
    const unbound = setup({ loadError: notBound });
    const broken = setup({ loadError: new Error('boom') });
    pin('hydrate.failed', [
      await step(() => unbound.engine.hydrate()),
      await step(() => broken.engine.hydrate()),
      await step(() => broken.engine.leases()),
    ]);
  });

  it('logs a failed persistence write', async () => {
    const h = setup({ writeError: new Error('redis down') });
    pin('persistence.failed', [await step(() => h.engine.handle(selecting(MAC_A, '10.0.0.10'), SID))]);
  });
});

describe('malformed input', () => {
  it('drops a missing or unknown message type', async () => {
    const h = setup();
    const proxy = setup({ mode: 'PROXY', networks: [{ interfaceKey: 'eth0', subnets: [pxeSubnet()] }] });
    pin('malformed.messageType', [
      await step(() => h.engine.handle(msg(null), SID)),
      await step(() => h.engine.handle(msg(99), SID)),
      await step(() => h.engine.handle(msg(OFFER), SID)),
      await step(() => h.engine.handle(msg(0), SID)),
      await step(() => proxy.engine.handle(pxe(DISCOVER, [0, 7], { chaddr: MAC_B }), SID, true)),
      await step(() => proxy.engine.handle({ ...pxe(DISCOVER, [0, 7]), messageType: null }, SID)),
      await step(() => proxy.engine.handle({ ...pxe(REQUEST, [0, 7]), messageType: null }, SID, true)),
    ]);
  });

  it('treats options 50 and 54 of the wrong length as absent', async () => {
    const h = setup();
    await acquire(h, MAC_C, '10.0.0.12');
    const steps: unknown[] = [];
    for (const len of [0, 3, 5]) {
      const bad = Buffer.alloc(len, 10);
      steps.push(
        await step(() =>
          h.engine.handle(
            msg(REQUEST, { options: opts([OPT_SERVER_ID, bad], [OPT_REQUESTED_IP, ip('10.0.0.10')]) }),
            SID,
          ),
        ),
      );
      steps.push(
        await step(() =>
          h.engine.handle(msg(REQUEST, { options: opts([OPT_SERVER_ID, ip(SID)], [OPT_REQUESTED_IP, bad]) }), SID),
        ),
      );
      steps.push(
        await step(() =>
          h.engine.handle(msg(DISCOVER, { chaddr: MAC_B, options: opts([OPT_REQUESTED_IP, bad]) }), SID),
        ),
      );
      steps.push(
        await step(() => h.engine.handle(msg(DECLINE, { chaddr: MAC_C, options: opts([OPT_SERVER_ID, bad]) }), SID)),
      );
      steps.push(
        await step(() =>
          h.engine.handle(
            msg(RELEASE, { chaddr: MAC_A, ciaddr: '10.0.0.10', options: opts([OPT_SERVER_ID, bad]) }),
            SID,
          ),
        ),
      );
    }
    pin('malformed.optionLength', steps);
  });

  it('handles an all-zero or broadcast requested IP', async () => {
    const h = setup();
    const steps: unknown[] = [];
    for (const addr of ['0.0.0.0', '255.255.255.255', '10.0.0.255', '10.0.0.0']) {
      steps.push(await step(() => h.engine.handle(selecting(MAC_A, addr), SID)));
      steps.push(await step(() => h.engine.handle(msg(REQUEST, { options: opts([OPT_REQUESTED_IP, ip(addr)]) }), SID)));
      steps.push(
        await step(() =>
          h.engine.handle(msg(DISCOVER, { chaddr: MAC_B, options: opts([OPT_REQUESTED_IP, ip(addr)]) }), SID),
        ),
      );
    }
    steps.push(await step(() => h.engine.handle(msg(REQUEST, { ciaddr: '255.255.255.255' }), SID)));
    pin('malformed.requestedIp', steps);
  });

  it('ignores empty or truncated options 61 and 93', async () => {
    const h = setup({ networks: [{ interfaceKey: 'eth0', subnets: [pxeSubnet({ rangeEnd: '10.0.0.20' })] }] });
    pin('malformed.clientIdArch', [
      await step(() => h.engine.handle(msg(DISCOVER, { options: opts([OPT_CLIENT_ID, Buffer.alloc(0)]) }), SID)),
      await step(() =>
        h.engine.handle(msg(DISCOVER, { chaddr: MAC_B, options: opts([OPT_CLIENT_ID, Buffer.from([1])]) }), SID),
      ),
      await step(() =>
        h.engine.handle(msg(DISCOVER, { chaddr: MAC_C, options: opts([OPT_CLIENT_ARCH, Buffer.alloc(0)]) }), SID),
      ),
      await step(() =>
        h.engine.handle(
          msg(REQUEST, { ciaddr: '10.0.0.12', chaddr: MAC_C, options: opts([OPT_CLIENT_ARCH, Buffer.from([0])]) }),
          SID,
        ),
      ),
      await step(() => h.engine.handle(pxe(DISCOVER, [0, 0, 0], { chaddr: '00:0b:82:01:fc:45' }), SID)),
      await step(() => h.engine.handle(pxe(DISCOVER, [0x12, 0x34], { chaddr: '00:0b:82:01:fc:46' }), SID)),
    ]);
  });

  it('reads option 77 garbage as a non-iPXE user class', async () => {
    const h = setup({ networks: [{ interfaceKey: 'eth0', subnets: [pxeSubnet({ rangeEnd: '10.0.0.20' })] }] });
    const steps: unknown[] = [];
    const classes = [
      Buffer.alloc(0),
      Buffer.from([0xff, 0x00, 0x41]),
      Buffer.from([0x04, 0x69, 0x50, 0x58, 0x45]),
      Buffer.from('ipxe'),
    ];
    for (const [i, userClass] of classes.entries()) {
      steps.push(
        await step(() =>
          h.engine.handle(
            pxe(DISCOVER, [0, 7], { chaddr: `00:0b:82:01:fd:0${i}`, options: opts([OPT_USER_CLASS, userClass]) }),
            SID,
          ),
        ),
      );
    }
    pin('malformed.userClass', steps);
  });

  it('handles a chaddr that is not a valid MAC', async () => {
    const h = setup();
    pin('malformed.chaddr', [
      await step(() => h.engine.handle(msg(DISCOVER, { chaddr: 'zz:zz:zz:zz:zz:zz' }), SID)),
      await step(() => h.engine.leases()),
      await step(() => h.engine.handle(selecting('not-a-mac', '192.168.5.5'), SID)),
      await step(() => h.engine.handle(msg(DISCOVER, { chaddr: '' }), SID)),
      await step(() => h.engine.handle(msg(DISCOVER, { chaddr: '00:11:22:33:44:55:66:77' }), SID)),
      await step(() => h.engine.handle(msg(INFORM, { chaddr: '00-0B-82-01-FC-99' }), SID)),
      await step(() => h.engine.leases()),
    ]);
  });
});

describe('server id and PXE detection branches', () => {
  const blocked = (h: Harness, addr: string): boolean => h.engine.getSubnets().some((s) => s.blockedUntil.has(addr));

  it('accepts a decline addressed to the primary server id on a subnet with its own server id', async () => {
    const h = setup({ networks: [{ interfaceKey: 'eth0', subnets: [subnetOn(1)] }] });
    await prime(() =>
      h.engine.handle(
        msg(DECLINE, { options: opts([OPT_SERVER_ID, ip(SID)], [OPT_REQUESTED_IP, ip('10.0.1.10')]) }),
        SID,
      ),
    );
    expect(blocked(h, '10.0.1.10')).toBe(true);
  });

  it('accepts a decline addressed to a secondary subnet server id', async () => {
    const h = setup({
      networks: [
        { interfaceKey: 'eth0', subnets: [subnet()] },
        { interfaceKey: 'eth1', subnets: [subnetOn(1)] },
      ],
    });
    await prime(() =>
      h.engine.handle(
        msg(DECLINE, { options: opts([OPT_SERVER_ID, ip('10.0.1.1')], [OPT_REQUESTED_IP, ip('10.0.1.10')]) }),
        SID,
      ),
    );
    expect(blocked(h, '10.0.1.10')).toBe(true);
  });

  it('serves PXE boot when only a per-arch bootfile is set', () => {
    expect(setup({ networks: [{ interfaceKey: 'eth0', subnets: [subnet()] }] }).engine.servesPxeBoot()).toBe(false);
    const h = setup({
      networks: [{ interfaceKey: 'eth0', subnets: [subnet({ bootfileByArch: new Map([[7, 'ipxe-amd64.efi']]) })] }],
    });
    expect(h.engine.servesPxeBoot()).toBe(true);
  });

  it('treats a vendor class that only contains PXEClient as a non-PXE client', async () => {
    const networks = [{ interfaceKey: 'eth0', subnets: [pxeSubnet()] }];
    const vendor = await stepOn({ networks }, (engine) =>
      engine.handle(msg(DISCOVER, { options: opts([OPT_VENDOR_CLASS, Buffer.from('xPXEClient', 'ascii')]) }), SID),
    );
    const plain = await stepOn({ networks }, (engine) => engine.handle(msg(DISCOVER), SID));
    expect(vendor).toEqual(plain);
  });
});

describe('relay agent information', () => {
  const RELAY_INFO = Buffer.from([0x01, 0x04, 0x65, 0x74, 0x68, 0x31, 0x05, 0x04, 0x0a, 0x00, 0x01, 0x01]);
  const ECHO = `82:${RELAY_INFO.toString('hex')}`;
  const withInfo = (info: Buffer): Array<[number, Buffer]> => [[OPT_RELAY_AGENT_INFO, info]];
  const optionTokens = (r: DhcpReply | null): string[] => (r === null ? [] : (decode(r)[4] ?? '').split(' ').slice(1));
  const relayHarness = (): Harness =>
    setup({
      networks: [{ interfaceKey: 'eth0', subnets: [subnet(), subnetOn(1)] }],
      relayed: [subnetOn(6, { serverId: '', relayAgentIp: '10.9.9.9' })],
    });

  it('echoes option 82 unchanged and last on offer, ack, nak and proxy replies', () => {
    const h = relayHarness();
    const offer = h.engine.handle(msg(DISCOVER, { giaddr: '10.9.9.9', options: opts(...withInfo(RELAY_INFO)) }), SID);
    const ack = h.engine.handle(selecting(MAC_B, '10.0.0.10', SID, withInfo(RELAY_INFO)), SID);
    const nak = h.engine.handle(selecting(MAC_C, '192.168.5.5', SID, withInfo(RELAY_INFO)), SID);
    const proxy = setup({ mode: 'PROXY', networks: [{ interfaceKey: 'eth0', subnets: [pxeSubnet()] }] }).engine.handle(
      pxe(DISCOVER, [0, 7], { options: opts(...withInfo(RELAY_INFO)) }),
      SID,
    );
    const plain = h.engine.handle(msg(DISCOVER, { chaddr: '00:0b:82:01:fc:45' }), SID);
    expect([offer, ack, nak, proxy].map((r) => [r?.isNak === true, optionTokens(r).at(-1)])).toEqual([
      [false, ECHO],
      [false, ECHO],
      [true, ECHO],
      [false, ECHO],
    ]);
    expect([
      plain?.isNak === true,
      plain === null,
      optionTokens(plain).some((token) => token.startsWith('82:')),
    ]).toEqual([false, false, false]);
  });

  it('selects the subnet named by link selection ahead of the giaddr match', () => {
    const h = relayHarness();
    const select = (giaddr: string, ciaddr: string, ...subOptions: number[][]): string | null =>
      h.engine.selectSubnet(
        msg(DISCOVER, { giaddr, ciaddr, options: opts(...withInfo(Buffer.from(subOptions.flat()))) }),
        null,
      )?.cidr ?? null;
    expect([
      select('10.9.9.9', '0.0.0.0', [5, 4, 10, 0, 1, 1]),
      select('10.9.9.9', '0.0.0.0', [1, 4, 0x65, 0x74, 0x68, 0x31], [5, 4, 10, 0, 1, 1]),
      select('10.9.9.9', '0.0.0.0', [1, 0], [5, 4, 10, 0, 1, 1]),
      select('10.9.9.9', '0.0.0.0', [5, 4, 192, 168, 9, 1], [5, 4, 10, 0, 1, 1]),
      select('10.9.9.9', '0.0.0.0', [5, 4, 192, 168, 9, 1]),
      select('10.9.9.9', '0.0.0.0', [5, 3, 10, 0, 1]),
      select('10.9.9.9', '0.0.0.0', [5, 4, 10, 0, 1]),
      select('10.9.9.9', '0.0.0.0', [1, 9, 5, 4, 10, 0, 1, 1]),
      select('0.0.0.0', '10.0.0.20', [5, 4, 10, 0, 1, 1]),
    ]).toEqual([
      '10.0.1.0/24',
      '10.0.1.0/24',
      '10.0.1.0/24',
      '10.0.1.0/24',
      '10.0.6.0/24',
      '10.0.6.0/24',
      '10.0.6.0/24',
      '10.0.6.0/24',
      '10.0.0.0/24',
    ]);
  });

  it('offers from the linked subnet and answers the relay', () => {
    const h = relayHarness();
    const offer = h.engine.handle(
      msg(DISCOVER, { giaddr: '10.9.9.9', options: opts(...withInfo(Buffer.from([5, 4, 10, 0, 1, 1]))) }),
      SID,
    );
    expect([offer?.yiaddr, offer?.target, offer?.sourceIp]).toEqual([
      '10.0.1.10',
      { address: '10.9.9.9', port: 67 },
      '10.0.1.1',
    ]);
  });
});

const EXPECTED: Record<string, unknown> = {
  'telemetry.created': [
    'brokkr-bridge brokkr.dhcp.messages DHCP messages handled and replies produced by the engine, by message type',
  ],
  'telemetry.droppedStandby': [['result void', 'count 1 {"type":"dropped_standby"}']],
  'discover.offer': [
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
  ],
  'request.selecting': [
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"request"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 "node-1" 4600',
      'observer lease 00:0b:82:01:fc:42 leased AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"ack"}',
    ],
    ['result [{"ip":"10.0.0.10","mac":"00:0b:82:01:fc:42","expiresAt":4600}]'],
  ],
  'request.selecting.otherServer': [['result null', 'count 1 {"type":"request"}']],
  'request.selecting.peer': [
    ['result ["10.0.0.2"]'],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"request"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 leased AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"ack"}',
    ],
  ],
  'request.selecting.secondary': [
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.1.10 source=10.0.1.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.1.10 si=10.0.1.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000101 1:ffffff00 28:0a0001ff 3:0a000101 6:0a000101 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"request"}',
      'store put 10.0.1.10 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 leased AUTHORITATIVE 10.0.1.10',
      'count 1 {"type":"ack"}',
    ],
  ],
  'request.selecting.outside': [
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
  ],
  'request.selecting.outsidePool': [
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.1.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000101',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
  ],
  'request.selecting.leased': [
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
  ],
  'request.initReboot': [
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"request"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 4700',
      'observer lease 00:0b:82:01:fc:42 leased AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"ack"}',
    ],
  ],
  'request.initReboot.rejections': [
    ['result null', 'count 1 {"type":"request"}'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    ['result null', 'count 1 {"type":"request"}'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
  ],
  'request.renewRebind': [
    [
      'reply target=10.0.0.10:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=10.0.0.10 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"request"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 6400',
      'observer lease 00:0b:82:01:fc:42 leased AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"ack"}',
    ],
    [
      'reply target=10.0.0.10:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400008000 ci=10.0.0.10 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"request"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 6400',
      'observer lease 00:0b:82:01:fc:42 leased AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"ack"}',
    ],
  ],
  'request.renew.rejections': [
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    ['result null', 'count 1 {"type":"request"}'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    [
      'reply target=10.0.0.50:68 yiaddr=10.0.0.50 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=10.0.0.50 yi=10.0.0.50 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4400000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:000001f4 58:0000007d 59:000000fa',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"request"}',
      'store put 10.0.0.50 00:0b:82:01:fc:44 null 1500',
      'observer lease 00:0b:82:01:fc:44 leased AUTHORITATIVE 10.0.0.50',
      'count 1 {"type":"ack"}',
    ],
  ],
  'request.renew.blockedExcluded': [
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4400000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
  ],
  'request.leaseTime': [
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000078 58:0000001e 59:0000003c',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"request"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 1120',
      'observer lease 00:0b:82:01:fc:42 leased AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"ack"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.11 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.11 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"request"}',
      'store put 10.0.0.11 00:0b:82:01:fc:43 null 4600',
      'observer lease 00:0b:82:01:fc:43 leased AUTHORITATIVE 10.0.0.11',
      'count 1 {"type":"ack"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.12 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.12 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4400000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"request"}',
      'store put 10.0.0.12 00:0b:82:01:fc:44 null 4600',
      'observer lease 00:0b:82:01:fc:44 leased AUTHORITATIVE 10.0.0.12',
      'count 1 {"type":"ack"}',
    ],
  ],
  'discover.rediscover': [
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000a28 58:0000028a 59:00000514',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
    ['result 1'],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.11 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.11 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store delete 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'store put 10.0.0.11 00:0b:82:01:fc:42 null 5600',
      'observer lease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.11',
      'count 1 {"type":"offer"}',
    ],
    ['result [{"ip":"10.0.0.11","mac":"00:0b:82:01:fc:42","expiresAt":5600}]'],
  ],
  'request.crossSubnet': [
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.1.10 source=10.0.1.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.1.10 si=10.0.1.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000101 1:ffffff00 28:0a0001ff 3:0a000101 6:0a000101 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"request"}',
      'store delete 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'store put 10.0.1.10 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 leased AUTHORITATIVE 10.0.1.10',
      'count 1 {"type":"ack"}',
    ],
    ['result [{"ip":"10.0.1.10","mac":"00:0b:82:01:fc:42","expiresAt":4600}]'],
  ],
  inform: [
    [
      'reply target=10.0.0.50:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=10.0.0.50 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 3:0a000001 6:0a000001',
      'end=true pad=280 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 3:0a000001 6:0a000001',
      'end=true pad=280 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
    ],
    [
      'reply target=192.168.5.5:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=192.168.5.5 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 3:0a000001 6:0a000001',
      'end=true pad=280 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
    ],
    ['result null', 'count 1 {"type":"inform"}'],
  ],
  decline: [
    [
      'result null',
      'count 1 {"type":"decline"}',
      'store delete 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'log warn DHCP DECLINE from 00:0b:82:01:fc:42 for 10.0.0.10: address marked not available',
    ],
    ['result [["10.0.0.0/24",[["10.0.0.10","1600"]]]]'],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.11 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.11 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.11 00:0b:82:01:fc:43 null 4600',
      'observer lease 00:0b:82:01:fc:43 offered AUTHORITATIVE 10.0.0.11',
      'count 1 {"type":"offer"}',
    ],
  ],
  'decline.variants': [
    ['result null', 'count 1 {"type":"decline"}'],
    [
      'result null',
      'count 1 {"type":"decline"}',
      'log warn DHCP DECLINE from 00:0b:82:01:fc:44 for 10.0.0.12: address marked not available',
    ],
    ['result null', 'count 1 {"type":"decline"}'],
    [
      'result null',
      'count 1 {"type":"decline"}',
      'store delete 10.0.0.11 00:0b:82:01:fc:43 null 4600',
      'log warn DHCP DECLINE from 00:0b:82:01:fc:43 for 10.0.0.11: address marked not available',
    ],
    ['result null', 'count 1 {"type":"decline"}'],
    ['result [["10.0.0.0/24",[["10.0.0.12","1600"],["10.0.0.11","1600"]]]]'],
    ['result [{"ip":"10.0.0.10","mac":"00:0b:82:01:fc:42","expiresAt":4600}]'],
  ],
  'decline.permanent': [
    [
      'result null',
      'count 1 {"type":"decline"}',
      'log warn DHCP DECLINE from 00:0b:82:01:fc:42 for 10.0.0.10: address marked not available',
    ],
    ['result [["10.0.0.0/24",[["10.0.0.10","Infinity"]]]]'],
  ],
  release: [
    ['result null', 'count 1 {"type":"release"}'],
    ['result null', 'count 1 {"type":"release"}'],
    ['result null', 'count 1 {"type":"release"}'],
    ['result null', 'count 1 {"type":"release"}'],
    ['result null', 'count 1 {"type":"release"}', 'store put 10.0.0.10 00:0b:82:01:fc:42 null 0'],
    ['result [{"ip":"10.0.0.10","mac":"00:0b:82:01:fc:42","expiresAt":0}]'],
    ['result null', 'count 1 {"type":"release"}', 'store put 10.0.0.10 00:0b:82:01:fc:42 null 0'],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
  ],
  'select.table': [
    ['result ["10.0.0.0/24","10.0.1.0/24","10.0.2.0/24","10.0.5.0/24","10.0.6.0/24","10.0.7.0/24"]'],
    ['result "10.0.6.0/24"'],
    ['result "10.0.5.0/24"'],
    ['result "10.0.7.0/24"'],
    ['result null'],
    ['result null'],
    ['result "10.0.0.0/24"'],
    ['result null'],
    ['result "10.0.6.0/24"'],
    ['result "10.0.1.0/24"'],
    ['result null'],
    ['result "10.0.2.0/24"'],
    ['result "10.0.2.0/24"'],
    ['result "10.0.0.0/24"'],
    ['result "10.0.0.0/24"'],
    ['result "10.0.0.0/24"'],
  ],
  'select.shared': [
    ['result "10.0.1.0/24"'],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.1.10 source=10.0.1.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.1.10 si=10.0.1.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000101 1:ffffff00 28:0a0001ff 3:0a000101 6:0a000101 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.1.10 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.1.10',
      'count 1 {"type":"offer"}',
    ],
    ['result "10.0.0.0/24"'],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:43 null 4600',
      'observer lease 00:0b:82:01:fc:43 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
  ],
  'select.reserved': [
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.1.40 source=10.0.1.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.1.40 si=10.0.1.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000101 1:ffffff00 28:0a0001ff 3:0a000101 6:0a000101 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.1.40 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.1.40',
      'count 1 {"type":"offer"}',
    ],
  ],
  'select.exhausted': [
    ['result "10.0.0.0/24"'],
    ['result null', 'count 1 {"type":"discover"}'],
    ['result null', 'count 1 {"type":"discover"}', 'observer decision 00:0b:82:01:fc:42 no-address AUTHORITATIVE'],
    ['result null', 'count 1 {"type":"discover"}', 'observer decision 00:0b:82:01:fc:42 no-subnet AUTHORITATIVE'],
  ],
  'select.relayed': [
    [
      'reply target=10.0.5.1:67 yiaddr=10.0.5.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.5.10 si=10.0.0.1 gi=10.0.5.1',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0005ff 3:0a000501 6:0a000501 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.5.10 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.5.10',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=255.255.255.255',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 3:0a000001 6:0a000001',
      'end=true pad=280 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.5.11 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.5.11 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 28:0a0005ff 3:0a000501 6:0a000501 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"request"}',
      'store put 10.0.5.11 00:0b:82:01:fc:43 null 4600',
      'observer lease 00:0b:82:01:fc:43 leased AUTHORITATIVE 10.0.5.11',
      'count 1 {"type":"ack"}',
    ],
    [
      'reply target=10.0.5.1:67 yiaddr=10.0.5.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.5.10 si=10.0.0.1 gi=10.0.5.1',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 28:0a0005ff 3:0a000501 6:0a000501 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"request"}',
      'store put 10.0.5.10 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 leased AUTHORITATIVE 10.0.5.10',
      'count 1 {"type":"ack"}',
    ],
    [
      'reply target=10.8.0.1:67 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=10.8.0.1',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
  ],
  'pxe.authoritative': [
    ['result true'],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:43 null 4600',
      'observer lease 00:0b:82:01:fc:43 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.11 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.11 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31 67:697078652d616d6436342e65666900',
      'end=true pad=229 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.11 00:0b:82:01:fc:42 null 4600',
      'observer decision 00:0b:82:01:fc:42 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file="ipxe-arm64.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31 67:697078652d61726d36342e65666900',
      'end=true pad=229 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:43 null 4600',
      'observer decision 00:0b:82:01:fc:43 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.20 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.20 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4400000000000000000000 cookie=63825363',
      'sname="" file="snp-amd64.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31 67:736e702d616d6436342e65666900',
      'end=true pad=230 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.20 00:0b:82:01:fc:44 null 4600',
      'observer decision 00:0b:82:01:fc:44 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31 67:697078652d616d6436342e65666900',
      'end=true pad=229 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:43 null 4600',
      'observer decision 00:0b:82:01:fc:43 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'observer decision 00:0b:82:01:fc:42 nak AUTHORITATIVE',
      'count 1 {"type":"nak"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'observer decision 00:0b:82:01:fc:42 nak AUTHORITATIVE',
      'count 1 {"type":"nak"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.12 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.12 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4700000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31',
      'end=true pad=246 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.12 00:0b:82:01:fc:47 null 4600',
      'observer decision 00:0b:82:01:fc:47 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
  ],
  'pxe.legacyBios': [
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31 67:697078652d616d6436342e65666900',
      'end=true pad=229 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'log error PXE-101 Client requested legacy BIOS network boot: 00:0b:82:01:fc:42 requested client arch 0x0000. Set the machine firmware to UEFI and disable CSM. The zone controller serves UEFI iPXE only and ships no legacy build.',
      'observer decision 00:0b:82:01:fc:42 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31 67:697078652d616d6436342e65666900',
      'end=true pad=229 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'observer decision 00:0b:82:01:fc:42 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31 67:697078652d616d6436342e65666900',
      'end=true pad=229 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'observer decision 00:0b:82:01:fc:42 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31 67:697078652d616d6436342e65666900',
      'end=true pad=229 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'log error PXE-101 Client requested legacy BIOS network boot: 00:0b:82:01:fc:42 requested client arch 0x0000. Set the machine firmware to UEFI and disable CSM. The zone controller serves UEFI iPXE only and ships no legacy build.',
      'observer decision 00:0b:82:01:fc:42 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
  ],
  'pxe.bootFields': [
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.7 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="tftp.lab" file="boot.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.11 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.11 si=10.0.0.7 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 67:626f6f742e65666900 66:746674702e6c6162',
      'end=true pad=235 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.11 00:0b:82:01:fc:43 null 4600',
      'observer lease 00:0b:82:01:fc:43 offered AUTHORITATIVE 10.0.0.11',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.12 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.12 si=10.0.0.7 gi=0.0.0.0',
      'chaddr=000b8201fc4400000000000000000000 cookie=63825363',
      'sname="tftp.lab" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.12 00:0b:82:01:fc:44 null 4600',
      'observer lease 00:0b:82:01:fc:44 offered AUTHORITATIVE 10.0.0.12',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=10.0.0.50:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=10.0.0.50 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 3:0a000001 6:0a000001',
      'end=true pad=280 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.12 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.12 si=10.0.0.7 gi=0.0.0.0',
      'chaddr=000b8201fc4400000000000000000000 cookie=63825363',
      'sname="tftp.lab" file="boot.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.12 00:0b:82:01:fc:44 null 4600',
      'observer decision 00:0b:82:01:fc:44 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
  ],
  'pxe.port': [
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:05 54:0a000001 60:505845436c69656e74 66:31302e302e302e31 67:697078652d616d6436342e65666900 43:060108ff',
      'end=true pad=254 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"ack"}',
      'observer decision 00:0b:82:01:fc:42 offered AUTHORITATIVE',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:05 54:0a000001 60:505845436c69656e74 66:31302e302e302e31 67:697078652d616d6436342e65666900 43:060108ff',
      'end=true pad=254 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
      'observer decision 00:0b:82:01:fc:42 offered AUTHORITATIVE',
    ],
    ['result null', 'count 1 {"type":"discover"}'],
    ['result null', 'count 1 {"type":"request"}'],
    ['result null', 'count 1 {"type":"request"}', 'observer decision 00:0b:82:01:fc:42 no-subnet AUTHORITATIVE'],
    ['result null', 'count 1 {"type":"request"}', 'observer decision 00:0b:82:01:fc:42 refused-allowlist PROXY'],
    ['result null', 'count 1 {"type":"inform"}', 'observer decision 00:0b:82:01:fc:42 no-subnet PROXY'],
  ],
  'pxe.proxy': [
    ['result true'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000001 60:505845436c69656e74 66:31302e302e302e31 67:697078652d616d6436342e65666900 43:060108ff',
      'end=true pad=254 nonzero=0',
      'count 1 {"type":"discover"}',
      'count 1 {"type":"offer"}',
      'observer decision 00:0b:82:01:fc:42 offered PROXY',
    ],
    [
      'reply target=10.0.0.254:67 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=10.0.0.1 gi=10.0.0.254',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file="ipxe-arm64.efi"',
      'options 53:02 54:0a000001 60:505845436c69656e74 66:31302e302e302e31 67:697078652d61726d36342e65666900 43:060108ff',
      'end=true pad=254 nonzero=0',
      'count 1 {"type":"discover"}',
      'count 1 {"type":"offer"}',
      'observer decision 00:0b:82:01:fc:42 offered PROXY',
    ],
    ['result null', 'count 1 {"type":"discover"}'],
    ['result null', 'count 1 {"type":"request"}'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:05 54:0a000001 60:505845436c69656e74 66:31302e302e302e31 67:697078652d616d6436342e65666900 43:060108ff',
      'end=true pad=254 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"ack"}',
      'observer decision 00:0b:82:01:fc:42 offered PROXY',
    ],
    [
      'reply target=10.0.0.50:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:05 54:0a000001 60:505845436c69656e74 66:31302e302e302e31 67:697078652d616d6436342e65666900 43:060108ff',
      'end=true pad=254 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
      'observer decision 00:0b:82:01:fc:42 offered PROXY',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 60:505845436c69656e74 66:31302e302e302e31',
      'end=true pad=277 nonzero=0',
      'count 1 {"type":"discover"}',
      'count 1 {"type":"offer"}',
      'observer decision 00:0b:82:01:fc:42 offered PROXY',
    ],
    ['result null', 'count 1 {"type":"decline"}'],
    ['result []'],
  ],
  'pxe.allowList': [
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000001 60:505845436c69656e74 66:31302e302e302e31 67:697078652d616d6436342e65666900 43:060108ff',
      'end=true pad=254 nonzero=0',
      'count 1 {"type":"discover"}',
      'count 1 {"type":"offer"}',
      'observer decision 00:0b:82:01:fc:42 offered PROXY',
    ],
    ['result null', 'count 1 {"type":"discover"}', 'observer decision 00:0b:82:01:fc:43 refused-allowlist PROXY'],
    ['result null', 'count 1 {"type":"discover"}', 'observer decision 00:0b:82:01:fc:42 refused-allowlist PROXY'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4400000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000001 60:505845436c69656e74 66:31302e302e302e31 67:697078652d616d6436342e65666900 43:060108ff',
      'end=true pad=254 nonzero=0',
      'count 1 {"type":"discover"}',
      'count 1 {"type":"offer"}',
      'observer decision 00:0b:82:01:fc:44 offered PROXY',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.3 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=10.0.0.3 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000003 60:505845436c69656e74',
      'end=true pad=287 nonzero=0',
      'count 1 {"type":"discover"}',
      'count 1 {"type":"offer"}',
      'observer decision 00:0b:82:01:fc:42 offered PROXY',
    ],
    ['result null', 'count 1 {"type":"discover"}', 'observer decision 00:0b:82:01:fc:42 no-subnet PROXY'],
  ],
  'pxe.perSubnetMode': [
    ['result true'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.1.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000101 60:505845436c69656e74 66:31302e302e302e31 67:697078652d616d6436342e65666900 43:060108ff',
      'end=true pad=254 nonzero=0',
      'count 1 {"type":"discover"}',
      'count 1 {"type":"offer"}',
      'observer decision 00:0b:82:01:fc:42 offered PROXY',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'observer decision 00:0b:82:01:fc:42 leased-no-boot AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
    ['result false'],
  ],
  'options.operator': [
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 51:00000e10 58:00000384 59:00000708 6:08080808 42:0a00007b',
      'end=true pad=250 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.11 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.11 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 51:00000e10 58:00000384 59:00000708 6:08080808 15:6c6162 42:0a00007b',
      'end=true pad=245 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.11 00:0b:82:01:fc:43 null 4600',
      'observer lease 00:0b:82:01:fc:43 offered AUTHORITATIVE 10.0.0.11',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=10.0.0.50:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=10.0.0.50 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 3:0a000001 6:0a000001 15:6c6162 42:0a00007b',
      'end=true pad=269 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
    ],
  ],
  'options.dns': [
    ['result null'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 3:0a000001 6:0a000001',
      'end=true pad=280 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
    ],
    ['result "10.0.0.2"'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 3:0a000001 6:0a0000010a000002',
      'end=true pad=276 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
    ],
    ['result "10.9.0.2"'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 3:0a000001 6:0a000001',
      'end=true pad=280 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
    ],
    ['result "10.0.0.1"'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 3:0a000001 6:0a000001',
      'end=true pad=280 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
    ],
    ['result "0.0.0.0"'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 3:0a000001 6:0a000001',
      'end=true pad=280 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
    ],
    ['result "10.0.0.255"'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 3:0a000001 6:0a0000010a0000ff',
      'end=true pad=276 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=0.0.0.0 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:00000000 1:ffffff00 3:0a000001',
      'end=true pad=286 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
    ],
    ['threw DhcpParseError: invalid IPv4 address: not-an-ip', 'count 1 {"type":"inform"}'],
  ],
  'standby.writesDisabled': [
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"request"}',
      'observer lease 00:0b:82:01:fc:42 leased AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"ack"}',
    ],
    ['result null', 'count 1 {"type":"release"}'],
    ['result void'],
    ['result true'],
    ['result []'],
  ],
  'standby.writesEnabled': [['result void', 'store pruneExpired 1042']],
  'standby.seedDeclines': [
    ['result void'],
    ['result [["10.0.0.0/24",[["10.0.0.10","10000"]]],["10.0.0.0/24",[["10.0.0.10","1600"]]],["10.0.2.0/24",[]]]'],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.11 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.11 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.11 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.11',
      'count 1 {"type":"offer"}',
    ],
  ],
  'standby.revokeReset': [
    ['result true', 'store delete 10.0.0.10 00:0b:82:01:fc:42 null 4600'],
    ['result false'],
    ['result [{"ip":"10.0.0.11","mac":"00:0b:82:01:fc:43","expiresAt":4600}]'],
    ['result void'],
    ['result []'],
    ['result [["10.0.0.0/24",[]]]'],
  ],
  'hydrate.ok': [
    [
      'result true',
      'store loadAll',
      'log warn DHCP hydrate: dropping lease 192.168.5.5 (mac 00:0b:82:01:fc:44): not in any subnet',
    ],
    [
      'result [{"ip":"10.0.0.10","mac":"00:0b:82:01:fc:42","expiresAt":1100},{"ip":"10.0.1.11","mac":"00:0b:82:01:fc:43","expiresAt":999}]',
    ],
    ['result [["10.0.0.0/24",[["10.0.0.12","1600"]]],["10.0.1.0/24",[]]]'],
  ],
  'hydrate.failed': [
    [
      'result false',
      'store loadAll',
      'log error DHCP lease hydrate failed (lease cache not yet bound (startup ordering)); will NOT answer until hydrate succeeds, retrying',
    ],
    [
      'result false',
      'store loadAll',
      'log error DHCP lease hydrate failed (lease store error (boom)); will NOT answer until hydrate succeeds, retrying',
    ],
    ['result []'],
  ],
  'persistence.failed': [
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"request"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 leased AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"ack"}',
      'log warn DHCP lease persistence write failed: redis down',
    ],
  ],
  'malformed.messageType': [
    ['result null'],
    ['result null'],
    ['result null', 'count 1 {"type":"offer"}'],
    ['result null'],
    ['result null', 'count 1 {"type":"discover"}'],
    ['result null'],
    ['result null'],
  ],
  'malformed.optionLength': [
    ['result null', 'count 1 {"type":"request"}'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:43 null 4600',
      'observer lease 00:0b:82:01:fc:43 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
    [
      'result null',
      'count 1 {"type":"decline"}',
      'store delete 10.0.0.12 00:0b:82:01:fc:44 null 4600',
      'log warn DHCP DECLINE from 00:0b:82:01:fc:44 for 10.0.0.12: address marked not available',
    ],
    ['result null', 'count 1 {"type":"release"}'],
    ['result null', 'count 1 {"type":"request"}'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:43 null 4600',
      'observer lease 00:0b:82:01:fc:43 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
    ['result null', 'count 1 {"type":"decline"}'],
    ['result null', 'count 1 {"type":"release"}'],
    ['result null', 'count 1 {"type":"request"}'],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:43 null 4600',
      'observer lease 00:0b:82:01:fc:43 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
    ['result null', 'count 1 {"type":"decline"}'],
    ['result null', 'count 1 {"type":"release"}'],
  ],
  'malformed.requestedIp': [
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:43 null 4600',
      'observer lease 00:0b:82:01:fc:43 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:43 null 4600',
      'observer lease 00:0b:82:01:fc:43 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    ['result null', 'count 1 {"type":"request"}'],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:43 null 4600',
      'observer lease 00:0b:82:01:fc:43 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
    ['result null', 'count 1 {"type":"request"}'],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:43 null 4600',
      'observer lease 00:0b:82:01:fc:43 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=true len=548',
      'bootp 020106000000123400008000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:06 54:0a000001',
      'end=true pad=298 nonzero=0',
      'count 1 {"type":"request"}',
      'count 1 {"type":"nak"}',
    ],
  ],
  'malformed.clientIdArch': [
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fc:42 null 4600',
      'observer lease 00:0b:82:01:fc:42 offered AUTHORITATIVE 10.0.0.10',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.11 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.11 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4300000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.11 00:0b:82:01:fc:43 null 4600',
      'observer lease 00:0b:82:01:fc:43 offered AUTHORITATIVE 10.0.0.11',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.12 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.12 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4400000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31 67:697078652d616d6436342e65666900',
      'end=true pad=229 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.12 00:0b:82:01:fc:44 null 4600',
      'observer decision 00:0b:82:01:fc:44 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=10.0.0.12:68 yiaddr=10.0.0.12 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=10.0.0.12 yi=10.0.0.12 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4400000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:05 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31 67:697078652d616d6436342e65666900',
      'end=true pad=229 nonzero=0',
      'count 1 {"type":"request"}',
      'store put 10.0.0.12 00:0b:82:01:fc:44 null 4600',
      'observer decision 00:0b:82:01:fc:44 leased AUTHORITATIVE',
      'count 1 {"type":"ack"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.13 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.13 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4500000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31 67:697078652d616d6436342e65666900',
      'end=true pad=229 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.13 00:0b:82:01:fc:45 null 4600',
      'log error PXE-101 Client requested legacy BIOS network boot: 00:0b:82:01:fc:45 requested client arch 0x0000. Set the machine firmware to UEFI and disable CSM. The zone controller serves UEFI iPXE only and ships no legacy build.',
      'observer decision 00:0b:82:01:fc:45 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.14 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.14 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fc4600000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31 67:697078652d616d6436342e65666900',
      'end=true pad=229 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.14 00:0b:82:01:fc:46 null 4600',
      'observer decision 00:0b:82:01:fc:46 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
  ],
  'malformed.userClass': [
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.10 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.10 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fd0000000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31 67:697078652d616d6436342e65666900',
      'end=true pad=229 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 00:0b:82:01:fd:00 null 4600',
      'observer decision 00:0b:82:01:fd:00 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.11 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.11 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fd0100000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31 67:697078652d616d6436342e65666900',
      'end=true pad=229 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.11 00:0b:82:01:fd:01 null 4600',
      'observer decision 00:0b:82:01:fd:01 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.12 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.12 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fd0200000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31',
      'end=true pad=246 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.12 00:0b:82:01:fd:02 null 4600',
      'observer decision 00:0b:82:01:fd:02 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.13 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.13 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=000b8201fd0300000000000000000000 cookie=63825363',
      'sname="" file="ipxe-amd64.efi"',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708 66:31302e302e302e31 67:697078652d616d6436342e65666900',
      'end=true pad=229 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.13 00:0b:82:01:fd:03 null 4600',
      'observer decision 00:0b:82:01:fd:03 leased AUTHORITATIVE',
      'count 1 {"type":"offer"}',
    ],
  ],
  'malformed.chaddr': [
    [
      'threw DhcpParseError: invalid MAC address: zz:zz:zz:zz:zz:zz',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.10 zz:zz:zz:zz:zz:zz null 4600',
      'observer lease zz:zz:zz:zz:zz:zz offered AUTHORITATIVE 10.0.0.10',
    ],
    ['result [{"ip":"10.0.0.10","mac":"zz:zz:zz:zz:zz:zz","expiresAt":4600}]'],
    ['threw DhcpParseError: invalid MAC address: not-a-mac', 'count 1 {"type":"request"}'],
    [
      'threw DhcpParseError: invalid MAC address: ',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.11  null 4600',
      'observer lease  offered AUTHORITATIVE 10.0.0.11',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=10.0.0.12 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=10.0.0.12 si=10.0.0.1 gi=0.0.0.0',
      'chaddr=00112233445566770000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:02 54:0a000001 1:ffffff00 28:0a0000ff 3:0a000001 6:0a000001 51:00000e10 58:00000384 59:00000708',
      'end=true pad=256 nonzero=0',
      'count 1 {"type":"discover"}',
      'store put 10.0.0.12 00:11:22:33:44:55:66:77 null 4600',
      'observer lease 00:11:22:33:44:55:66:77 offered AUTHORITATIVE 10.0.0.12',
      'count 1 {"type":"offer"}',
    ],
    [
      'reply target=255.255.255.255:68 yiaddr=0.0.0.0 source=10.0.0.1 nak=undefined len=548',
      'bootp 020106000000123400000000 ci=0.0.0.0 yi=0.0.0.0 si=0.0.0.0 gi=0.0.0.0',
      'chaddr=000b8201fc9900000000000000000000 cookie=63825363',
      'sname="" file=""',
      'options 53:05 54:0a000001 1:ffffff00 3:0a000001 6:0a000001',
      'end=true pad=280 nonzero=0',
      'count 1 {"type":"inform"}',
      'count 1 {"type":"ack"}',
    ],
    [
      'result [{"ip":"10.0.0.10","mac":"zz:zz:zz:zz:zz:zz","expiresAt":4600},{"ip":"10.0.0.11","mac":"","expiresAt":4600},{"ip":"10.0.0.12","mac":"00:11:22:33:44:55:66:77","expiresAt":4600}]',
    ],
  ],
};
