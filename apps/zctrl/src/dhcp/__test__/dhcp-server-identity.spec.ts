// Proves DhcpServerIdentity derives the server-id client-facing first, from the full set until NICs are served.
// resolvePrimary and resolveInterfaces are stubs over fixed interface lists.
import { describe, expect, it, vi } from 'vitest';

import type { NetworkInterface, selfPrimary } from '../../zctrl-network/self-network.js';
import type { DhcpLogger } from '../dhcp-manager-types.js';
import { DhcpServerIdentity } from '../dhcp-server-identity.js';
import { iface } from './test-factories.js';

const JOB = 'job-1';
const ETH0 = iface('eth0', '10.0.0.1');
const ETH1 = iface('eth1', '172.16.0.1');
const LO = iface('lo:1', '10.0.0.254');

const resolvePrimary: typeof selfPrimary = (opts, discover) => {
  const list = (discover?.() ?? []).filter((i) => opts?.clientFacingOnly !== true || !i.name.startsWith('lo'));
  const first = list[0];
  if (first === undefined) return null;
  return { ip: first.ip, netmask: first.netmask, prefix: first.prefix, network: first.network, broadcast: 'unused' };
};

function setup(all: () => NetworkInterface[]) {
  const logger = {
    info: vi.fn<DhcpLogger['info']>(),
    warn: vi.fn<DhcpLogger['warn']>(),
    error: vi.fn<DhcpLogger['error']>(),
  };
  const resolveInterfaces = vi.fn(all);
  const identity = new DhcpServerIdentity(vi.fn(resolvePrimary), resolveInterfaces, logger);
  return { identity, logger, resolveInterfaces };
}

describe('DhcpServerIdentity', () => {
  it('warns only while no server-id was ever derived', () => {
    let list: NetworkInterface[] = [];
    const { identity, logger } = setup(() => list);

    identity.refresh([], JOB);
    expect(identity.serverId).toBe('');
    expect(identity.primaryInterface).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith('DHCP server: no interface IPv4 to derive a server-id', { jobId: JOB });

    list = [ETH0];
    identity.refresh([], JOB);
    list = [];
    identity.refresh([], JOB);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(identity.serverId).toBe('10.0.0.1');
  });

  it('resolves from the full set before NICs are served, then from the served set', () => {
    const { identity, logger, resolveInterfaces } = setup(() => [ETH0, ETH1]);

    identity.refresh([], JOB);
    expect(identity.serverId).toBe('10.0.0.1');
    expect(identity.primaryInterface).toEqual({ name: 'eth0', ip: '10.0.0.1' });
    expect(resolveInterfaces).toHaveBeenCalledTimes(1);

    identity.refresh([ETH1], JOB);
    expect(identity.serverId).toBe('172.16.0.1');
    expect(resolveInterfaces).toHaveBeenCalledTimes(1);
    expect(logger.info.mock.calls).toEqual([
      ['DHCP server-id resolved from primary interface: 10.0.0.1', { jobId: JOB }],
      ['DHCP server-id refreshed: 10.0.0.1 -> 172.16.0.1', { jobId: JOB }],
    ]);
  });

  it('prefers a client-facing interface over a lo alias and falls back to the alias alone', () => {
    const { identity } = setup(() => []);

    identity.refresh([LO, ETH0], JOB);
    expect(identity.serverId).toBe('10.0.0.1');

    identity.refresh([LO], JOB);
    expect(identity.primaryInterface).toEqual({ name: 'lo:1', ip: '10.0.0.254' });
  });
});
