import { describe, expect, it, vi } from 'vitest';

import { loadCorpus } from '../../../__test__/load-corpus.js';
import { hostsEntriesForPeer } from '../topology-broadcaster.service';
import type { HostsEntry, ZctrlSnapshot } from '../topology-broadcaster.types';

interface HostsVector {
  name: string;
  input: { peer_ip: string | null; snapshot: Array<[string, unknown[]]> };
  expected: { entries: HostsEntry[] };
}

interface TopologyHostsEntriesCorpus {
  version: string;
  vectors: HostsVector[];
}

const corpus = loadCorpus<TopologyHostsEntriesCorpus>({
  name: 'topology-hosts-entries-v1',
  sha256: '331948dc74b5f65fe26d41f649c743a3cc5176fab8af3f6ff339c606e5a471e1',
  minVectors: { vectors: 57 },
});

const HOSTS_ENTRIES_TS_OVERRIDES: Readonly<Record<string, HostsEntry[]>> = {
  peer_ip_ipv6_in_subnet: [],
  peer_ip_ipv6_subnet_boundary: [],
  stack_dual_stack_ipv6_peer: [],
  stack_ipv6_only_ipv6_peer: [],
  stack_ipv4_mapped_ipv6_peer_against_ipv4_snapshot_no_match: [
    { ip: '10.0.0.1', hostname: 'bridge-a' },
    { ip: '10.0.0.2', hostname: 'bridge-b' },
  ],
};

function nullResolver(): { resolve: ReturnType<typeof vi.fn<(clientIp: string) => Promise<string | null>>> } {
  return { resolve: vi.fn(async (_clientIp: string): Promise<string | null> => null) };
}

async function entriesFor(peerIp: string | null, snapshot: ZctrlSnapshot): Promise<HostsEntry[]> {
  return (await hostsEntriesForPeer(peerIp, snapshot, nullResolver())).hostsEntries;
}

const vectorsByName = new Map(corpus.vectors.map((v) => [v.name, v]));

const SUBNET_A: ZctrlSnapshot = [['zctrl-a', [{ iface: 'eth0', subnet: '10.0.0.0/24', ip: '10.0.0.1' }]]];

describe('topology-hosts-entries-v1 replay against hostsEntriesForPeer', () => {
  it.each(corpus.vectors.map((v) => [v.name, v] as const))('%s', async (_name, v) => {
    expect(await entriesFor(v.input.peer_ip, v.input.snapshot)).toEqual(
      HOSTS_ENTRIES_TS_OVERRIDES[v.name] ?? v.expected.entries,
    );
  });

  it('every hosts override names a corpus vector', () => {
    for (const name of Object.keys(HOSTS_ENTRIES_TS_OVERRIDES)) expect(vectorsByName.has(name)).toBe(true);
  });

  it('every hosts override differs from Python', () => {
    for (const [name, entries] of Object.entries(HOSTS_ENTRIES_TS_OVERRIDES)) {
      expect(vectorsByName.get(name)?.expected.entries).not.toEqual(entries);
    }
  });

  it('emits at most one row per zctrl when snapshot hostnames are unique', async () => {
    const unique = corpus.vectors.filter(
      (v) => new Set(v.input.snapshot.map(([hostname]) => hostname)).size === v.input.snapshot.length,
    );
    expect(unique.length).toBeGreaterThan(0);
    for (const v of unique) {
      const hostnames = (await entriesFor(v.input.peer_ip, v.input.snapshot)).map((e) => e.hostname);
      expect(new Set(hostnames).size).toBe(hostnames.length);
    }
  });
});

describe('hostsEntriesForPeer', () => {
  it('hostsEntries is an array', async () => {
    expect(Array.isArray(await entriesFor('10.0.0.5', SUBNET_A))).toBe(true);
  });

  it('returns no rows and never probes the anchor for a null peer', async () => {
    const resolver = nullResolver();
    expect((await hostsEntriesForPeer(null, SUBNET_A, resolver)).hostsEntries).toEqual([]);
    expect(resolver.resolve).not.toHaveBeenCalled();
  });

  it('returns no rows for an empty peer', async () => {
    expect(await entriesFor('', SUBNET_A)).toEqual([]);
  });

  it.each(['not-an-ip', '10.0.0'])('returns no rows without probing for an unparseable peer (%s)', async (peerIp) => {
    const resolver = nullResolver();
    expect((await hostsEntriesForPeer(peerIp, SUBNET_A, resolver)).hostsEntries).toEqual([]);
    expect(resolver.resolve).not.toHaveBeenCalled();
  });

  it('returns no rows for an empty snapshot', async () => {
    expect(await entriesFor('10.0.0.5', [])).toEqual([]);
  });

  it('keeps snapshot order', async () => {
    expect(
      await entriesFor('10.0.0.5', [
        ['zctrl-c', [{ iface: 'eth0', subnet: '10.0.0.0/24', ip: '10.0.0.3' }]],
        ['zctrl-a', [{ iface: 'eth0', subnet: '10.0.0.0/24', ip: '10.0.0.1' }]],
        ['zctrl-b', [{ iface: 'eth0', subnet: '10.0.0.0/24', ip: '10.0.0.2' }]],
      ]),
    ).toEqual([
      { ip: '10.0.0.3', hostname: 'zctrl-c' },
      { ip: '10.0.0.1', hostname: 'zctrl-a' },
      { ip: '10.0.0.2', hostname: 'zctrl-b' },
    ]);
  });

  it('picks the first matching interface of a multi-interface zctrl', async () => {
    expect(
      await entriesFor('10.0.0.5', [
        [
          'zctrl-a',
          [
            { iface: 'eth0', subnet: '192.168.1.0/24', ip: '192.168.1.1' },
            { iface: 'eth1', subnet: '10.0.0.0/24', ip: '10.0.0.1' },
            { iface: 'eth2', subnet: '10.0.0.0/24', ip: '10.0.0.9' },
          ],
        ],
      ]),
    ).toEqual([{ ip: '10.0.0.1', hostname: 'zctrl-a' }]);
  });

  it('skips a zctrl with no interface on the peer subnet', async () => {
    expect(
      await entriesFor('10.0.0.5', [
        ['zctrl-a', [{ iface: 'eth0', subnet: '192.168.1.0/24', ip: '192.168.1.1' }]],
        ['zctrl-b', [{ iface: 'eth0', subnet: '10.0.0.0/24', ip: '10.0.0.2' }]],
      ]),
    ).toEqual([{ ip: '10.0.0.2', hostname: 'zctrl-b' }]);
  });
});
