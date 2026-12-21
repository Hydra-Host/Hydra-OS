// Proves the revocation drain and the peer DNS / server-id refresh apply results to the engine and log failures.
// The engine, lease store and resolvers are object-literal stubs.
import { describe, expect, it, vi } from 'vitest';

import { drainLeaseRevocations, refreshPeerDnsIp, refreshPeerServerIds } from '../dhcp-manager-maintenance.js';
import type { DhcpLogger } from '../dhcp-manager-types.js';
import type { LeaseStore } from '../lease-store/lease-store.js';

const JOB = 'job-1';

function makeLogger() {
  return { info: vi.fn<DhcpLogger['info']>(), warn: vi.fn<DhcpLogger['warn']>(), error: vi.fn<DhcpLogger['error']>() };
}

function makeStore(takeRevocations: () => Promise<string[]>): LeaseStore {
  return {
    loadAll: async () => [],
    put: async () => undefined,
    delete: async () => undefined,
    pruneExpired: async () => 0,
    takeRevocations,
  };
}

describe('DHCP manager maintenance', () => {
  it('revokes each queued lease and logs whether a lease was held', async () => {
    const logger = makeLogger();
    const revokeLease = vi.fn((ip: string) => ip === '10.0.0.5');

    await drainLeaseRevocations(
      makeStore(async () => ['10.0.0.5', '10.0.0.6']),
      { revokeLease },
      logger,
      JOB,
    );

    expect(revokeLease.mock.calls).toEqual([['10.0.0.5'], ['10.0.0.6']]);
    expect(logger.info.mock.calls).toEqual([
      ['DHCP lease 10.0.0.5 revoked by operator request', { jobId: JOB }],
      ['DHCP lease 10.0.0.6 revocation requested but no lease was held', { jobId: JOB }],
    ]);
  });

  it('skips without a store and logs a failed drain', async () => {
    const logger = makeLogger();
    const revokeLease = vi.fn(() => true);

    await drainLeaseRevocations(undefined, { revokeLease }, logger, JOB);
    await drainLeaseRevocations(
      makeStore(async () => {
        throw new Error('redis down');
      }),
      { revokeLease },
      logger,
      JOB,
    );

    expect(revokeLease).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith('DHCP revocation drain failed: redis down', { jobId: JOB });
  });

  it('applies the resolved peer DNS IP and server-ids', async () => {
    const logger = makeLogger();
    const setPeerDnsIp = vi.fn();
    const setPeerServerIds = vi.fn();

    await refreshPeerDnsIp({ setPeerDnsIp }, async () => '10.0.0.53', logger, JOB);
    await refreshPeerServerIds({ setPeerServerIds }, async () => new Set(['10.0.0.2']), logger, JOB);

    expect(setPeerDnsIp).toHaveBeenCalledWith('10.0.0.53');
    expect(setPeerServerIds).toHaveBeenCalledWith(new Set(['10.0.0.2']));
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('keeps the engine peer state and logs when a resolver fails', async () => {
    const logger = makeLogger();
    const setPeerDnsIp = vi.fn();
    const setPeerServerIds = vi.fn();
    const fail = async (): Promise<never> => {
      throw new Error('peer read failed');
    };

    await refreshPeerDnsIp({ setPeerDnsIp }, fail, logger, JOB);
    await refreshPeerServerIds({ setPeerServerIds }, fail, logger, JOB);

    expect(setPeerDnsIp).not.toHaveBeenCalled();
    expect(setPeerServerIds).not.toHaveBeenCalled();
    expect(logger.warn.mock.calls).toEqual([
      ['DHCP peer-DNS-IP refresh failed: peer read failed', { jobId: JOB }],
      ['DHCP peer-server-id refresh failed: peer read failed', { jobId: JOB }],
    ]);
  });
});
