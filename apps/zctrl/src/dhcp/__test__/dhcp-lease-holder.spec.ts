// Proves the lease store is written only at the ACK of a REQUEST, with the subnet lease time, and that only the holder releases or declines.
// One /24 with pool .10-.12 on a recording lease store; the clock is a variable.
import { describe, expect, it } from 'vitest';

import {
  DHCPACK,
  DHCPDECLINE,
  DHCPDISCOVER,
  DHCPNAK,
  DHCPOFFER,
  DHCPRELEASE,
  DHCPREQUEST,
  OPT_LEASE_TIME,
  OPT_RELAY_AGENT_INFO,
  OPT_REQUESTED_IP,
  OPT_SERVER_ID,
  encodeIp,
  encodeUint32,
} from '../dhcp-options.js';
import { DhcpEngine, type DhcpReply } from '../dhcp-server.js';
import type { LeaseRecord } from '../lease-store/lease-record.js';
import type { LeaseStore } from '../lease-store/lease-store.js';
import type { DhcpMessage } from '../protocol.js';
import { OFFER_TTL_SECONDS, type SubnetConfig } from '../subnet.js';
import { reparseReply, request } from './test-factories.js';

const SERVER_ID = '10.0.0.1';
const HOLDER = '00:0b:82:01:fc:42';
const OTHER = '00:0b:82:01:fc:43';
const LEASE = 3600;

function subnetConfig(): SubnetConfig {
  return {
    serverId: SERVER_ID,
    rangeStart: '10.0.0.10',
    rangeEnd: '10.0.0.12',
    subnetMask: '255.255.255.0',
    routers: [],
    dnsServers: [],
    dnsSelf: false,
    leaseTtlSeconds: LEASE,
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
  };
}

interface Rig {
  engine: DhcpEngine;
  puts: LeaseRecord[];
  warnings: string[];
  clock: { now: number };
  flush: () => Promise<void>;
}

function rig(overrides: Partial<SubnetConfig> = {}, relayed: SubnetConfig[] = []): Rig {
  const clock = { now: 1_000 };
  const puts: LeaseRecord[] = [];
  const warnings: string[] = [];
  const store: LeaseStore = {
    loadAll: async () => [],
    put: async (lease) => void puts.push(lease),
    delete: async () => {},
    pruneExpired: async () => 0,
    takeRevocations: async () => [],
  };
  const engine = DhcpEngine.fromSubnets(
    {
      mode: 'AUTHORITATIVE',
      networks: [{ interfaceKey: 'eth0', subnets: [{ ...subnetConfig(), ...overrides }] }],
      relayed,
    },
    () => clock.now,
    store,
    { warn: (message) => void warnings.push(message), error: () => {} },
  );
  return { engine, puts, warnings, clock, flush: () => new Promise((resolve) => setImmediate(resolve)) };
}

function decoded(reply: DhcpReply | null): { type: number | null; yiaddr: string; options: Map<number, Buffer> } {
  if (reply === null) throw new Error('no reply');
  const parsed = reparseReply(reply.reply);
  return { type: parsed.messageType, yiaddr: parsed.yiaddr, options: parsed.options };
}

function discover(mac: string, extra: Array<[number, Buffer]> = []): DhcpMessage {
  return request(DHCPDISCOVER, { chaddr: mac, options: new Map(extra) });
}

function selecting(mac: string, addr: string, extra: Array<[number, Buffer]> = []): DhcpMessage {
  return request(DHCPREQUEST, {
    chaddr: mac,
    options: new Map([[OPT_SERVER_ID, encodeIp(SERVER_ID)], [OPT_REQUESTED_IP, encodeIp(addr)], ...extra]),
  });
}

function release(mac: string, addr: string): DhcpMessage {
  return request(DHCPRELEASE, {
    chaddr: mac,
    ciaddr: addr,
    options: new Map([[OPT_SERVER_ID, encodeIp(SERVER_ID)]]),
  });
}

function decline(mac: string, addr: string): DhcpMessage {
  return request(DHCPDECLINE, {
    chaddr: mac,
    options: new Map([
      [OPT_SERVER_ID, encodeIp(SERVER_ID)],
      [OPT_REQUESTED_IP, encodeIp(addr)],
    ]),
  });
}

function renewing(mac: string, ciaddr: string, extra: Partial<DhcpMessage> = {}): DhcpMessage {
  return { ...request(DHCPREQUEST, { chaddr: mac, ciaddr }), ...extra };
}

function acquire(r: Rig, mac: string): string {
  const offer = decoded(r.engine.handle(discover(mac), SERVER_ID));
  const ack = decoded(r.engine.handle(selecting(mac, offer.yiaddr), SERVER_ID));
  expect(ack.type).toBe(DHCPACK);
  return ack.yiaddr;
}

describe('DISCOVER writes no lease', () => {
  it('offers an address and leaves the lease store and the lease table untouched', async () => {
    const r = rig();

    const offer = decoded(r.engine.handle(discover(HOLDER), SERVER_ID));
    await r.flush();

    expect(offer.type).toBe(DHCPOFFER);
    expect(offer.yiaddr).toBe('10.0.0.10');
    expect(r.puts).toEqual([]);
    expect(r.engine.leases()).toEqual([]);
  });

  it('writes the lease at the ACK of the REQUEST', async () => {
    const r = rig();

    acquire(r, HOLDER);
    await r.flush();

    expect(r.puts).toEqual([{ ip: '10.0.0.10', mac: HOLDER, hostname: null, expiresAt: 1_000 + LEASE }]);
    expect(r.engine.leases()).toEqual([{ ip: '10.0.0.10', mac: HOLDER, expiresAt: 1_000 + LEASE }]);
  });

  it.each([60, 200, 100_000])('grants the subnet lease at the ACK although the client asks for %i s', async (ask) => {
    const r = rig();
    r.engine.handle(discover(HOLDER, [[OPT_LEASE_TIME, encodeUint32(ask)]]), SERVER_ID);

    const ack = decoded(
      r.engine.handle(selecting(HOLDER, '10.0.0.10', [[OPT_LEASE_TIME, encodeUint32(ask)]]), SERVER_ID),
    );
    await r.flush();

    expect(ack.options.get(OPT_LEASE_TIME)?.readUInt32BE(0)).toBe(LEASE);
    expect(r.puts.map((put) => put.expiresAt)).toEqual([1_000 + LEASE]);
  });

  it('keeps the offered time of a re-DISCOVER at the remaining lease, never at the time the client asks for', async () => {
    const r = rig();
    acquire(r, HOLDER);
    r.clock.now = 1_100;

    const offer = decoded(r.engine.handle(discover(HOLDER, [[OPT_LEASE_TIME, encodeUint32(60_000)]]), SERVER_ID));
    await r.flush();

    expect(offer.options.get(OPT_LEASE_TIME)?.readUInt32BE(0)).toBe(LEASE - 100);
    expect(r.puts).toHaveLength(1);
  });
});

describe('an offer is held in memory for its MAC', () => {
  it('offers the same address again to the same MAC', () => {
    const r = rig();

    const first = decoded(r.engine.handle(discover(HOLDER), SERVER_ID)).yiaddr;
    const second = decoded(r.engine.handle(discover(HOLDER), SERVER_ID)).yiaddr;

    expect(second).toBe(first);
  });

  it('does not offer a held address to another MAC, even when that MAC asks for it', () => {
    const r = rig();
    const held = decoded(r.engine.handle(discover(HOLDER), SERVER_ID)).yiaddr;

    const other = decoded(r.engine.handle(discover(OTHER, [[OPT_REQUESTED_IP, encodeIp(held)]]), SERVER_ID));

    expect(other.yiaddr).not.toBe(held);
  });

  it('NAKs a REQUEST from another MAC for the address that is offered to someone else', async () => {
    const r = rig();
    const held = decoded(r.engine.handle(discover(HOLDER), SERVER_ID)).yiaddr;

    const reply = decoded(r.engine.handle(selecting(OTHER, held), SERVER_ID));
    await r.flush();

    expect(reply.type).toBe(DHCPNAK);
    expect(r.puts).toEqual([]);
  });

  it('frees the address once the offer has expired without a REQUEST', () => {
    const r = rig();
    const held = decoded(r.engine.handle(discover(HOLDER), SERVER_ID)).yiaddr;
    r.clock.now += OFFER_TTL_SECONDS + 1;

    const other = decoded(r.engine.handle(discover(OTHER, [[OPT_REQUESTED_IP, encodeIp(held)]]), SERVER_ID));

    expect(other.yiaddr).toBe(held);
  });

  it('exhausts the pool across offers and recovers it when they expire', () => {
    const r = rig();
    for (const last of [1, 2, 3]) {
      expect(r.engine.handle(discover(`00:00:00:00:01:0${last}`), SERVER_ID)).not.toBeNull();
    }
    expect(r.engine.handle(discover(OTHER), SERVER_ID)).toBeNull();

    r.clock.now += OFFER_TTL_SECONDS + 1;

    expect(r.engine.handle(discover(OTHER), SERVER_ID)).not.toBeNull();
  });
});

describe('RELEASE', () => {
  it('is honoured when it comes from the lease address', async () => {
    const r = rig();
    const addr = acquire(r, HOLDER);

    r.engine.handle(release(HOLDER, addr), SERVER_ID, false, null, addr);
    await r.flush();

    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 0 }]);
    expect(r.puts.at(-1)).toEqual({ ip: addr, mac: HOLDER, hostname: null, expiresAt: 0 });
  });

  it('is ignored when it comes from another address', () => {
    const r = rig();
    const addr = acquire(r, HOLDER);

    r.engine.handle(release(HOLDER, addr), SERVER_ID, false, null, '10.0.0.77');

    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 1_000 + LEASE }]);
  });

  it('is ignored when the source is unknown', () => {
    const r = rig();
    const addr = acquire(r, HOLDER);

    r.engine.handle(release(HOLDER, addr), SERVER_ID);
    r.engine.handle(release(HOLDER, addr), SERVER_ID, false, null, null);

    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 1_000 + LEASE }]);
  });

  it('is honoured through a configured relay whose address is the source and the giaddr', () => {
    const r = rig({ relayAgentIp: '10.0.0.2' });
    const addr = acquire(r, HOLDER);
    const relayed = { ...release(HOLDER, addr), giaddr: '10.0.0.2' };

    r.engine.handle(relayed, SERVER_ID, false, null, '10.0.0.2');

    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 0 }]);
  });

  it('is ignored when a relayed packet comes from a source other than its giaddr', () => {
    const r = rig({ relayAgentIp: '10.0.0.2' });
    const addr = acquire(r, HOLDER);
    const relayed = { ...release(HOLDER, addr), giaddr: '10.0.0.2' };

    r.engine.handle(relayed, SERVER_ID, false, null, '10.0.0.99');

    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 1_000 + LEASE }]);
  });
});

describe('a relay that names the client link by link selection', () => {
  const RELAY = '192.0.2.9';
  const linkSelected = (mac: string, addr: string): DhcpMessage => ({
    ...release(mac, addr),
    giaddr: RELAY,
    options: new Map([
      [OPT_SERVER_ID, encodeIp(SERVER_ID)],
      [OPT_RELAY_AGENT_INFO, Buffer.from([5, 4, 10, 0, 0, 5])],
    ]),
  });

  it('is ignored on a RELEASE when the relay is not configured for the subnet', () => {
    const r = rig();
    const addr = acquire(r, HOLDER);

    r.engine.handle(linkSelected(HOLDER, addr), SERVER_ID, false, null, RELAY);

    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 1_000 + LEASE }]);
  });

  it('is honoured on a RELEASE when the relay is the configured relay of the subnet', () => {
    const r = rig({ relayAgentIp: RELAY });
    const addr = acquire(r, HOLDER);

    r.engine.handle(linkSelected(HOLDER, addr), SERVER_ID, false, null, RELAY);

    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 0 }]);
  });

  describe('when the relay is configured on a sibling subnet that it serves', () => {
    const sibling = (): SubnetConfig => ({
      ...subnetConfig(),
      cidr: '10.0.2.0/24',
      rangeStart: '10.0.2.10',
      rangeEnd: '10.0.2.12',
      serverId: '',
      relayAgentIp: RELAY,
    });

    it('honours a RELEASE', () => {
      const r = rig({}, [sibling()]);
      const addr = acquire(r, HOLDER);

      r.engine.handle(linkSelected(HOLDER, addr), SERVER_ID, false, null, RELAY);

      expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 0 }]);
    });

    it('answers a RENEWING REQUEST', () => {
      const r = rig({}, [sibling()]);
      const addr = acquire(r, HOLDER);
      const renew = { ...renewing(HOLDER, addr), ...linkSelected(HOLDER, addr), messageType: DHCPREQUEST };

      const reply = decoded(r.engine.handle(renew, SERVER_ID, false, null, RELAY));

      expect(reply.type).toBe(DHCPACK);
    });

    it('honours a DECLINE', () => {
      const r = rig({}, [sibling()]);
      const addr = acquire(r, HOLDER);
      const declined = { ...decline(HOLDER, addr), ...linkSelected(HOLDER, addr), messageType: DHCPDECLINE };
      declined.options.set(OPT_REQUESTED_IP, encodeIp(addr));

      r.engine.handle(declined, SERVER_ID, false, null, RELAY);

      expect(r.engine.leases()).toEqual([]);
      expect(r.engine.getSubnets()[0]?.isBlocked(addr)).toBe(true);
    });

    it('answers an INIT-REBOOT REQUEST', () => {
      const r = rig({}, [sibling()]);
      const addr = acquire(r, HOLDER);
      const reboot = request(DHCPREQUEST, {
        chaddr: HOLDER,
        giaddr: RELAY,
        options: new Map([
          [OPT_REQUESTED_IP, encodeIp(addr)],
          [OPT_RELAY_AGENT_INFO, Buffer.from([5, 4, 10, 0, 0, 5])],
        ]),
      });

      const reply = decoded(r.engine.handle(reboot, SERVER_ID, false, null, RELAY));

      expect(reply.type).toBe(DHCPACK);
    });

    it('ignores a RELEASE from a source other than the relay', () => {
      const r = rig({}, [sibling()]);
      const addr = acquire(r, HOLDER);

      r.engine.handle(linkSelected(HOLDER, addr), SERVER_ID, false, null, '192.0.2.99');

      expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 1_000 + LEASE }]);
    });
  });
});

describe('DECLINE', () => {
  it('is honoured for the MAC that holds the lease', () => {
    const r = rig();
    const addr = acquire(r, HOLDER);

    r.engine.handle(decline(HOLDER, addr), SERVER_ID);

    expect(r.engine.leases()).toEqual([]);
    expect(r.engine.getSubnets()[0]?.isBlocked(addr)).toBe(true);
  });

  it('is honoured for the MAC that holds only the offer', () => {
    const r = rig();
    const offered = decoded(r.engine.handle(discover(HOLDER), SERVER_ID)).yiaddr;

    r.engine.handle(decline(HOLDER, offered), SERVER_ID);

    expect(r.engine.getSubnets()[0]?.isBlocked(offered)).toBe(true);
  });

  it('is ignored for an address that another MAC holds the lease of', () => {
    const r = rig();
    const addr = acquire(r, HOLDER);

    r.engine.handle(decline(OTHER, addr), SERVER_ID);

    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 1_000 + LEASE }]);
    expect(r.engine.getSubnets()[0]?.isBlocked(addr)).toBe(false);
  });

  it('is ignored for an address that another MAC holds the offer of', () => {
    const r = rig();
    const offered = decoded(r.engine.handle(discover(HOLDER), SERVER_ID)).yiaddr;

    r.engine.handle(decline(OTHER, offered), SERVER_ID);

    expect(r.engine.getSubnets()[0]?.isBlocked(offered)).toBe(false);
  });

  describe('with a lease in one subnet and an offer in a relayed one', () => {
    const RELAY = '10.0.2.1';
    const relayedRig = (): Rig =>
      rig({}, [
        {
          ...subnetConfig(),
          cidr: '10.0.2.0/24',
          rangeStart: '10.0.2.10',
          rangeEnd: '10.0.2.12',
          serverId: '',
          relayAgentIp: RELAY,
        },
      ]);
    const viaRelay = (message: DhcpMessage): DhcpMessage => ({ ...message, giaddr: RELAY });

    it('is honoured for the offer and leaves the lease as it was', async () => {
      const r = relayedRig();
      const leased = acquire(r, HOLDER);
      const offered = decoded(r.engine.handle(viaRelay(discover(HOLDER)), SERVER_ID, false, null, RELAY)).yiaddr;

      r.engine.handle(viaRelay(decline(HOLDER, offered)), SERVER_ID, false, null, RELAY);
      await r.flush();

      expect(offered).toBe('10.0.2.10');
      expect(r.engine.getSubnets()[1]?.isBlocked(offered)).toBe(true);
      expect(r.engine.getSubnets()[1]?.offeredTo(HOLDER)).toBeNull();
      expect(r.engine.leases()).toEqual([{ ip: leased, mac: HOLDER, expiresAt: 1_000 + LEASE }]);
    });

    it('is ignored for an address that the MAC holds no offer or lease of', () => {
      const r = relayedRig();
      const leased = acquire(r, HOLDER);

      r.engine.handle(viaRelay(decline(HOLDER, '10.0.2.11')), SERVER_ID, false, null, RELAY);

      expect(r.engine.getSubnets()[1]?.isBlocked('10.0.2.11')).toBe(false);
      expect(r.engine.leases()).toEqual([{ ip: leased, mac: HOLDER, expiresAt: 1_000 + LEASE }]);
      expect(r.warnings).toContain(
        `DHCP DECLINE from ${HOLDER} for 10.0.2.11 ignored: ${HOLDER} holds no offer or lease of it`,
      );
    });
  });

  it('is ignored for an address nobody holds', () => {
    const r = rig();

    r.engine.handle(decline(OTHER, '10.0.0.11'), SERVER_ID);

    expect(r.engine.getSubnets()[0]?.isBlocked('10.0.0.11')).toBe(false);
  });
});

describe('a REQUEST commits only for the client that holds the address', () => {
  it('NAKs a SELECTING REQUEST that no offer or lease backs and writes nothing', async () => {
    const r = rig();

    const reply = decoded(r.engine.handle(selecting(OTHER, '10.0.0.11'), SERVER_ID, false, null, '100.64.5.5'));
    await r.flush();

    expect(reply.type).toBe(DHCPNAK);
    expect(r.puts).toEqual([]);
    expect(r.engine.leases()).toEqual([]);
  });

  it('NAKs a SELECTING REQUEST for an address other than the one offered', async () => {
    const r = rig();
    decoded(r.engine.handle(discover(HOLDER), SERVER_ID));

    const reply = decoded(r.engine.handle(selecting(HOLDER, '10.0.0.12'), SERVER_ID));
    await r.flush();

    expect(reply.type).toBe(DHCPNAK);
    expect(r.puts).toEqual([]);
  });

  it('NAKs a RENEWING REQUEST for an address the MAC holds no lease of and writes nothing', async () => {
    const r = rig();

    const reply = decoded(r.engine.handle(renewing(OTHER, '10.0.0.12'), SERVER_ID, false, null, '10.0.0.12'));
    await r.flush();

    expect(reply.type).toBe(DHCPNAK);
    expect(r.puts).toEqual([]);
    expect(r.engine.leases()).toEqual([]);
  });

  it('renews the lease of the MAC from its own address', async () => {
    const r = rig();
    const addr = acquire(r, HOLDER);
    r.clock.now = 1_500;

    const reply = decoded(r.engine.handle(renewing(HOLDER, addr), SERVER_ID, false, null, addr));
    await r.flush();

    expect(reply.type).toBe(DHCPACK);
    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 1_500 + LEASE }]);
  });

  it('drops a RENEWING REQUEST that comes from another address and leaves the lease as it was', async () => {
    const r = rig();
    const addr = acquire(r, HOLDER);

    const reply = r.engine.handle(renewing(HOLDER, '10.0.0.12'), SERVER_ID, false, null, '192.0.2.99');
    await r.flush();

    expect(reply).toBeNull();
    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 1_000 + LEASE }]);
    expect(r.puts).toHaveLength(1);
    expect(r.warnings).toContain(`DHCP RENEWING REQUEST of 10.0.0.12 for ${HOLDER} ignored: sent from 192.0.2.99`);
  });

  it('does not move a lease to another address on a RENEWING REQUEST for that address', async () => {
    const r = rig();
    const addr = acquire(r, HOLDER);

    const reply = decoded(r.engine.handle(renewing(HOLDER, '10.0.0.12'), SERVER_ID, false, null, '10.0.0.12'));
    await r.flush();

    expect(reply.type).toBe(DHCPNAK);
    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 1_000 + LEASE }]);
  });

  it('accepts a RENEWING REQUEST through the relay of the subnet', () => {
    const r = rig({ relayAgentIp: '10.0.0.2' });
    const addr = acquire(r, HOLDER);

    const reply = decoded(
      r.engine.handle(renewing(HOLDER, addr, { giaddr: '10.0.0.2' }), SERVER_ID, false, null, '10.0.0.2'),
    );

    expect(reply.type).toBe(DHCPACK);
  });
});

describe('an address that the MAC held before is offered like any free address', () => {
  it('keeps the offer of a MAC whose lease expired from a second MAC', () => {
    const r = rig();
    const addr = acquire(r, HOLDER);
    r.clock.now += LEASE + 1_000;

    const again = decoded(r.engine.handle(discover(HOLDER), SERVER_ID)).yiaddr;
    const other = decoded(r.engine.handle(discover(OTHER), SERVER_ID)).yiaddr;
    const ack = decoded(r.engine.handle(selecting(HOLDER, again), SERVER_ID));

    expect(again).toBe(addr);
    expect(other).not.toBe(addr);
    expect(ack.type).toBe(DHCPACK);
  });

  it('keeps the offer of a MAC that released its lease from a second MAC', () => {
    const r = rig();
    const addr = acquire(r, HOLDER);
    r.engine.handle(release(HOLDER, addr), SERVER_ID, false, null, addr);

    const again = decoded(r.engine.handle(discover(HOLDER), SERVER_ID)).yiaddr;
    const other = decoded(r.engine.handle(discover(OTHER), SERVER_ID)).yiaddr;

    expect(again).toBe(addr);
    expect(other).not.toBe(addr);
  });
});

describe('RELEASE and DECLINE through a relay', () => {
  function relayed(message: DhcpMessage, giaddr: string): DhcpMessage {
    return { ...message, giaddr };
  }

  it('ignores a RELEASE whose giaddr is its own off-subnet source', () => {
    const r = rig();
    const addr = acquire(r, HOLDER);

    r.engine.handle(relayed(release(HOLDER, addr), '100.64.5.5'), SERVER_ID, false, null, '100.64.5.5');

    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 1_000 + LEASE }]);
  });

  it('ignores a RELEASE from an address on the subnet that is not the configured relay', () => {
    const r = rig({ relayAgentIp: '10.0.0.2' });
    const addr = acquire(r, HOLDER);

    r.engine.handle(relayed(release(HOLDER, addr), '10.0.0.77'), SERVER_ID, false, null, '10.0.0.77');

    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 1_000 + LEASE }]);
  });

  it('ignores a RELEASE from an on-subnet address when no relay is configured', () => {
    const r = rig();
    const addr = acquire(r, HOLDER);

    r.engine.handle(relayed(release(HOLDER, addr), '10.0.0.77'), SERVER_ID, false, null, '10.0.0.77');

    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 1_000 + LEASE }]);
  });

  it('honours a RELEASE from the configured relay', () => {
    const r = rig({ relayAgentIp: '10.0.0.2' });
    const addr = acquire(r, HOLDER);

    r.engine.handle(relayed(release(HOLDER, addr), '10.0.0.2'), SERVER_ID, false, null, '10.0.0.2');

    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 0 }]);
  });

  it('ignores a DECLINE that names the holder but comes from a routed source', () => {
    const r = rig();
    const addr = acquire(r, HOLDER);

    r.engine.handle(decline(HOLDER, addr), SERVER_ID, false, null, '100.64.5.5');

    expect(r.engine.leases()).toEqual([{ ip: addr, mac: HOLDER, expiresAt: 1_000 + LEASE }]);
    expect(r.engine.getSubnets()[0]?.isBlocked(addr)).toBe(false);
  });

  it('honours a DECLINE broadcast from 0.0.0.0', () => {
    const r = rig();
    const addr = acquire(r, HOLDER);

    r.engine.handle(decline(HOLDER, addr), SERVER_ID, false, null, '0.0.0.0');

    expect(r.engine.leases()).toEqual([]);
    expect(r.engine.getSubnets()[0]?.isBlocked(addr)).toBe(true);
  });

  it('honours a DECLINE from the address that it names', () => {
    const r = rig();
    const addr = acquire(r, HOLDER);

    r.engine.handle(decline(HOLDER, addr), SERVER_ID, false, null, addr);

    expect(r.engine.getSubnets()[0]?.isBlocked(addr)).toBe(true);
  });

  it('honours a DECLINE from the configured relay', () => {
    const r = rig({ relayAgentIp: '10.0.0.2' });
    const addr = acquire(r, HOLDER);

    r.engine.handle(relayed(decline(HOLDER, addr), '10.0.0.2'), SERVER_ID, false, null, '10.0.0.2');

    expect(r.engine.getSubnets()[0]?.isBlocked(addr)).toBe(true);
  });
});

describe('a rebuilt engine keeps the offers of the old one', () => {
  it('holds the offered address for its MAC after carryRuntimeStateFrom', () => {
    const old = rig();
    const offered = decoded(old.engine.handle(discover(HOLDER), SERVER_ID)).yiaddr;
    const fresh = rig();

    fresh.engine.carryRuntimeStateFrom(old.engine);

    const other = decoded(fresh.engine.handle(discover(OTHER, [[OPT_REQUESTED_IP, encodeIp(offered)]]), SERVER_ID));
    const ack = decoded(fresh.engine.handle(selecting(HOLDER, offered), SERVER_ID));
    expect(other.yiaddr).not.toBe(offered);
    expect(ack.type).toBe(DHCPACK);
  });

  it('does not keep an offer that has expired', () => {
    const old = rig();
    const offered = decoded(old.engine.handle(discover(HOLDER), SERVER_ID)).yiaddr;
    old.clock.now += OFFER_TTL_SECONDS + 1;
    const fresh = rig();
    fresh.clock.now = old.clock.now;

    fresh.engine.carryRuntimeStateFrom(old.engine);

    const other = decoded(fresh.engine.handle(discover(OTHER, [[OPT_REQUESTED_IP, encodeIp(offered)]]), SERVER_ID));
    expect(other.yiaddr).toBe(offered);
  });
});

describe('a rebuilt engine keeps the leases that the old one committed during the hydrate', () => {
  it('keeps the address for its holder and ACKs its renewal', async () => {
    const old = rig();
    const offered = decoded(old.engine.handle(discover(HOLDER), SERVER_ID)).yiaddr;
    const fresh = rig();
    await fresh.engine.hydrate();
    decoded(old.engine.handle(selecting(HOLDER, offered), SERVER_ID));

    fresh.engine.carryRuntimeStateFrom(old.engine);

    const other = decoded(fresh.engine.handle(discover(OTHER, [[OPT_REQUESTED_IP, encodeIp(offered)]]), SERVER_ID));
    const renewal = decoded(fresh.engine.handle(renewing(HOLDER, offered), SERVER_ID, false, null, offered));
    expect(other.yiaddr).not.toBe(offered);
    expect(renewal.type).toBe(DHCPACK);
  });

  it('does not carry a lease that has expired', () => {
    const old = rig();
    acquire(old, HOLDER);
    old.clock.now += LEASE + 1;
    const fresh = rig();
    fresh.clock.now = old.clock.now;

    fresh.engine.carryRuntimeStateFrom(old.engine);

    expect(fresh.engine.leases()).toEqual([]);
  });
});

describe('INIT-REBOOT', () => {
  function initReboot(mac: string, addr: string, extra: Partial<DhcpMessage> = {}): DhcpMessage {
    return { ...request(DHCPREQUEST, { chaddr: mac, options: new Map([[OPT_REQUESTED_IP, encodeIp(addr)]]) }), ...extra };
  }

  it('ACKs the MAC that holds the address, from 0.0.0.0', () => {
    const r = rig();
    const addr = acquire(r, HOLDER);

    const reply = decoded(r.engine.handle(initReboot(HOLDER, addr), SERVER_ID, false, null, '0.0.0.0'));

    expect(reply.type).toBe(DHCPACK);
  });

  it('is dropped when it comes from an address that is neither 0.0.0.0, the requested one nor the relay', async () => {
    const r = rig();
    const addr = acquire(r, HOLDER);
    r.engine.handle(release(HOLDER, addr), SERVER_ID, false, null, addr);
    await r.flush();
    const writes = r.puts.length;

    const reply = r.engine.handle(initReboot(HOLDER, addr), SERVER_ID, false, null, '100.64.5.5');
    await r.flush();

    expect(reply).toBeNull();
    expect(r.puts).toHaveLength(writes);
    expect(r.warnings).toContain(`DHCP INIT-REBOOT REQUEST of ${addr} for ${HOLDER} ignored: sent from 100.64.5.5`);
  });

  it('NAKs an address that the MAC never held and writes nothing', async () => {
    const r = rig();
    const addr = acquire(r, HOLDER);
    r.engine.handle(release(HOLDER, addr), SERVER_ID, false, null, addr);
    acquire(r, OTHER);
    await r.flush();
    const writes = r.puts.length;

    const reply = decoded(r.engine.handle(initReboot(HOLDER, '10.0.0.12'), SERVER_ID, false, null, '0.0.0.0'));
    await r.flush();

    expect(reply.type).toBe(DHCPNAK);
    expect(r.puts).toHaveLength(writes);
  });

  it('is answered through the relay of the subnet', () => {
    const r = rig({ relayAgentIp: '10.0.0.2' });
    const addr = acquire(r, HOLDER);

    const reply = decoded(
      r.engine.handle(initReboot(HOLDER, addr, { giaddr: '10.0.0.2' }), SERVER_ID, false, null, '10.0.0.2'),
    );

    expect(reply.type).toBe(DHCPACK);
  });
});
