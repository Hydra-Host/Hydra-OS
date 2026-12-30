// Pins the lease ledger's store call sequence (delete-before-put on reclaim, writesEnabled gating) and its in-RAM state rules.
// Two /24 subnets on a fake store that records every call; the clock is fixed.
import { describe, expect, it, vi } from 'vitest';

import { DhcpLeaseLedger, seedDeclines } from '../dhcp-engine-leases.js';
import { DHCPDISCOVER, DHCPREQUEST } from '../dhcp-options.js';
import type { LeaseRecord } from '../lease-store/lease-record.js';
import type { LeaseStore } from '../lease-store/lease-store.js';
import { Subnet, type SubnetConfig } from '../subnet.js';
import { request } from './test-factories.js';

const NOW = 1000;
const MAC = '00:00:00:00:00:0a';
const OTHER_MAC = '00:00:00:00:00:0b';

function subnetConfig(prefix: string): SubnetConfig {
  return {
    serverId: `${prefix}.1`,
    rangeStart: `${prefix}.10`,
    rangeEnd: `${prefix}.20`,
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
  };
}

interface FakeStore extends LeaseStore {
  calls: string[];
}

function fakeStore(opts: { live?: LeaseRecord[]; loadError?: Error; putError?: Error } = {}): FakeStore {
  const calls: string[] = [];
  return {
    calls,
    loadAll: () => {
      calls.push('loadAll');
      return opts.loadError !== undefined ? Promise.reject(opts.loadError) : Promise.resolve(opts.live ?? []);
    },
    put: (lease) => {
      calls.push(`put:${lease.ip}:${lease.expiresAt}`);
      return opts.putError !== undefined ? Promise.reject(opts.putError) : Promise.resolve();
    },
    delete: (lease) => {
      calls.push(`delete:${lease.ip}`);
      return Promise.resolve();
    },
    pruneExpired: (now) => {
      calls.push(`prune:${now}`);
      return Promise.resolve(0);
    },
    takeRevocations: () => Promise.resolve([]),
  };
}

function build(
  store: FakeStore = fakeStore(),
  relayAgentIp?: string,
): {
  ledger: DhcpLeaseLedger;
  subnets: Subnet[];
  store: FakeStore;
  logger: { warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
} {
  const now = (): number => NOW;
  const logger = { warn: vi.fn(), error: vi.fn() };
  const subnets = [
    new Subnet({ ...subnetConfig('10.0.0'), relayAgentIp }, now),
    new Subnet(subnetConfig('10.0.1'), now),
  ];
  return { ledger: new DhcpLeaseLedger(now, store, logger, subnets), subnets, store, logger };
}

function first(subnets: Subnet[]): Subnet {
  const subnet = subnets[0];
  if (subnet === undefined) throw new Error('no subnet');
  return subnet;
}

function second(subnets: Subnet[]): Subnet {
  const subnet = subnets[1];
  if (subnet === undefined) throw new Error('no second subnet');
  return subnet;
}

const CLIENT_ORIGIN = { sourceIp: '0.0.0.0', giaddr: '0.0.0.0' };

describe('DhcpLeaseLedger', () => {
  it('deletes the reclaimed record before putting the new lease', () => {
    const { ledger, subnets, store } = build();
    const subnet = first(subnets);

    expect(ledger.commitLease(subnet, request(DHCPDISCOVER), MAC, '10.0.0.10', null)).toBe(3600);
    ledger.commitLease(subnet, request(DHCPDISCOVER), MAC, '10.0.0.11', 'host-a');

    expect(store.calls).toEqual(['put:10.0.0.10:4600', 'delete:10.0.0.10', 'put:10.0.0.11:4600']);
    expect(subnet.leaseFor(MAC)?.ip).toBe('10.0.0.11');
  });

  it('forgets a lease held in another subnet before committing the new one', () => {
    const { ledger, subnets, store } = build();
    ledger.commitLease(first(subnets), request(DHCPDISCOVER), MAC, '10.0.0.10');

    ledger.commitLease(second(subnets), request(DHCPREQUEST), MAC, '10.0.1.10');

    expect(store.calls).toEqual(['put:10.0.0.10:4600', 'delete:10.0.0.10', 'put:10.0.1.10:4600']);
    expect(first(subnets).leaseFor(MAC)).toBeUndefined();
  });

  it('keeps in-RAM state but skips every store write while writes are disabled', async () => {
    const { ledger, subnets, store } = build();
    ledger.setWritesEnabled(false);

    ledger.commitLease(first(subnets), request(DHCPDISCOVER), MAC, '10.0.0.10');
    await ledger.pruneLeases();
    expect(ledger.revokeLease('10.0.0.10')).toBe(true);

    expect(store.calls).toEqual([]);
    ledger.setWritesEnabled(true);
    await ledger.pruneLeases();
    expect(store.calls).toEqual([`prune:${NOW}`]);
  });

  it('logs a failed write-through without throwing', async () => {
    const { ledger, subnets, logger } = build(fakeStore({ putError: new Error('boom') }));

    ledger.commitLease(first(subnets), request(DHCPDISCOVER), MAC, '10.0.0.10');
    await vi.waitFor(() => {
      expect(logger.warn).toHaveBeenCalledWith('DHCP lease persistence write failed: boom');
    });
  });

  it('resets lease indexes before adopting hydrated records, keeping decline backoffs', async () => {
    const live = [{ ip: '10.0.1.12', mac: 'aa:aa:aa:aa:aa:aa', hostname: null, expiresAt: 5000 }];
    const { ledger, subnets, store } = build(fakeStore({ live }));
    ledger.commitLease(first(subnets), request(DHCPDISCOVER), MAC, '10.0.0.10');
    first(subnets).block('10.0.0.15');

    await expect(ledger.hydrate()).resolves.toBe(true);

    expect(store.calls.at(-1)).toBe('loadAll');
    expect(first(subnets).leaseFor(MAC)).toBeUndefined();
    expect(second(subnets).leaseFor('aa:aa:aa:aa:aa:aa')?.ip).toBe('10.0.1.12');
    expect(first(subnets).isBlocked('10.0.0.15')).toBe(true);
  });

  it('warns and drops a hydrated record no subnet contains', async () => {
    const live = [{ ip: '192.0.2.9', mac: MAC, hostname: null, expiresAt: 5000 }];
    const { ledger, logger } = build(fakeStore({ live }));

    await expect(ledger.hydrate()).resolves.toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(`DHCP hydrate: dropping lease 192.0.2.9 (mac ${MAC}): not in any subnet`);
  });

  it('reports a failed hydrate and names an unbound lease cache', async () => {
    const notBound = new Error('not bound');
    notBound.name = 'DhcpLeaseCacheNotBoundError';
    const { ledger, logger } = build(fakeStore({ loadError: notBound }));

    await expect(ledger.hydrate()).resolves.toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      'DHCP lease hydrate failed (lease cache not yet bound (startup ordering)); will NOT answer until hydrate succeeds, retrying',
    );
  });

  it('revokes a held lease from memory and the store, and reports an unheld one', () => {
    const { ledger, subnets, store } = build();
    ledger.commitLease(first(subnets), request(DHCPDISCOVER), MAC, '10.0.0.10');

    expect(ledger.revokeLease('10.0.0.10')).toBe(true);
    expect(ledger.revokeLease('10.0.0.10')).toBe(false);
    expect(store.calls).toEqual(['put:10.0.0.10:4600', 'delete:10.0.0.10']);
  });

  it('forgets the declining MAC and blocks the declined address', () => {
    const { ledger, subnets, store, logger } = build();
    ledger.commitLease(first(subnets), request(DHCPDISCOVER), MAC, '10.0.0.10');

    ledger.decline(MAC, '10.0.0.10', CLIENT_ORIGIN);

    expect(store.calls).toEqual(['put:10.0.0.10:4600', 'delete:10.0.0.10']);
    expect(first(subnets).isBlocked('10.0.0.10')).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(`DHCP DECLINE from ${MAC} for 10.0.0.10: address marked not available`);
  });

  it('ignores a decline of an address that the declining MAC holds no offer or lease of', () => {
    const { ledger, subnets, store, logger } = build();
    ledger.commitLease(first(subnets), request(DHCPDISCOVER), OTHER_MAC, '10.0.0.10');

    ledger.decline(MAC, '10.0.0.10', CLIENT_ORIGIN);
    ledger.decline(MAC, '10.0.1.14', CLIENT_ORIGIN);

    expect(store.calls).toEqual(['put:10.0.0.10:4600']);
    expect(first(subnets).isBlocked('10.0.0.10')).toBe(false);
    expect(second(subnets).isBlocked('10.0.1.14')).toBe(false);
    expect(first(subnets).leaseFor(OTHER_MAC)?.ip).toBe('10.0.0.10');
    expect(logger.warn).toHaveBeenCalledWith(
      `DHCP DECLINE from ${MAC} for 10.0.0.10 ignored: ${MAC} holds no offer or lease of it`,
    );
  });

  it('blocks the address that the declining MAC was offered but never requested', () => {
    const { ledger, subnets, store } = build();
    ledger.holdOffer(first(subnets), request(DHCPDISCOVER), MAC, '10.0.0.10');

    ledger.decline(MAC, '10.0.0.10', CLIENT_ORIGIN);

    expect(store.calls).toEqual([]);
    expect(first(subnets).isBlocked('10.0.0.10')).toBe(true);
    expect(first(subnets).offeredTo(MAC)).toBeNull();
  });

  it('expires a released lease in place and ignores a release for another address', () => {
    const { ledger, subnets, store } = build();
    ledger.commitLease(first(subnets), request(DHCPDISCOVER), MAC, '10.0.0.10');

    ledger.release(MAC, '10.0.0.11', { sourceIp: '10.0.0.10', giaddr: '0.0.0.0' });
    ledger.release(MAC, '0.0.0.0', { sourceIp: '10.0.0.10', giaddr: '0.0.0.0' });

    expect(store.calls).toEqual(['put:10.0.0.10:4600', 'put:10.0.0.10:0']);
    expect(first(subnets).leaseFor(MAC)).toEqual({ ip: '10.0.0.10', mac: MAC, expiresAt: 0 });
  });

  it.each([
    ['another host', '10.0.0.77', '0.0.0.0'],
    ['an unknown source', null, '0.0.0.0'],
    ['a relay-less packet claiming a giaddr that is not its source', '10.0.0.77', '10.0.0.1'],
  ])('keeps the lease when the RELEASE comes from %s', (_label, sourceIp, giaddr) => {
    const { ledger, subnets, store } = build();
    ledger.commitLease(first(subnets), request(DHCPDISCOVER), MAC, '10.0.0.10');

    ledger.release(MAC, '10.0.0.10', { sourceIp, giaddr });

    expect(store.calls).toEqual(['put:10.0.0.10:4600']);
    expect(first(subnets).leaseFor(MAC)?.expiresAt).toBe(NOW + 3600);
  });

  it('accepts a RELEASE forwarded by a configured relay whose address is the packet source', () => {
    const { ledger, subnets, store } = build(undefined, '10.0.0.2');
    ledger.commitLease(first(subnets), request(DHCPDISCOVER), MAC, '10.0.0.10');

    ledger.release(MAC, '10.0.0.10', { sourceIp: '10.0.0.2', giaddr: '10.0.0.2' });

    expect(store.calls).toEqual(['put:10.0.0.10:4600', 'put:10.0.0.10:0']);
  });

  it('holds an offer in memory without writing the lease store, and re-offers the same address to that MAC only', () => {
    const { ledger, subnets, store } = build();
    const subnet = first(subnets);

    ledger.holdOffer(subnet, request(DHCPDISCOVER), MAC, '10.0.0.10');

    expect(store.calls).toEqual([]);
    expect(subnet.leaseFor(MAC)).toBeUndefined();
    expect(subnet.selectAddress(MAC, null)).toBe('10.0.0.10');
    expect(subnet.selectAddress(OTHER_MAC, '10.0.0.10')).not.toBe('10.0.0.10');
    expect(subnet.selectAddress(OTHER_MAC, null)).not.toBe('10.0.0.10');
  });

  it('writes the lease and drops the offer when the REQUEST is committed', () => {
    const { ledger, subnets, store } = build();
    const subnet = first(subnets);
    ledger.holdOffer(subnet, request(DHCPDISCOVER), MAC, '10.0.0.10');

    ledger.commitLease(subnet, request(DHCPREQUEST), MAC, '10.0.0.10');

    expect(store.calls).toEqual(['put:10.0.0.10:4600']);
    expect(subnet.offeredTo(MAC)).toBeNull();
  });

  it('clears every subnet lease and backoff on resetLeaseState', () => {
    const { ledger, subnets } = build();
    ledger.commitLease(first(subnets), request(DHCPDISCOVER), MAC, '10.0.0.10');
    first(subnets).block('10.0.0.15');

    ledger.resetLeaseState();

    expect(first(subnets).leases()).toEqual([]);
    expect(first(subnets).isBlocked('10.0.0.15')).toBe(false);
  });
});

describe('seedDeclines', () => {
  it('copies each backoff into every containing subnet, keeping the furthest expiry', () => {
    const now = (): number => NOW;
    const previous = [new Subnet(subnetConfig('10.0.0'), now), new Subnet(subnetConfig('10.0.0'), now)];
    first(previous).blockedUntil.set('10.0.0.12', 2000);
    second(previous).blockedUntil.set('10.0.0.12', 3000);
    const next = [
      new Subnet(subnetConfig('10.0.0'), now),
      new Subnet(subnetConfig('10.0.0'), now),
      new Subnet(subnetConfig('10.0.1'), now),
    ];

    seedDeclines(previous, next);

    expect(next.map((s) => s.blockedUntil.get('10.0.0.12'))).toEqual([3000, 3000, undefined]);
  });
});
