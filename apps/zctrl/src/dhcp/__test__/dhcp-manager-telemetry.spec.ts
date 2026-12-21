// Proves the manager telemetry creates proxy_refusals before the two subnet gauges and latches the refusal warning per MAC.
// @repo/telemetry is mocked with a recorder that keeps instrument creation order, counter adds and gauge callbacks.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createPxeObserver, registerSubnetGauges, type GaugedSubnet } from '../dhcp-manager-telemetry.js';
import type { DhcpLogger } from '../dhcp-manager-types.js';

type Observe = (value: number, attrs?: Record<string, unknown>) => void;

const rec = vi.hoisted(() => {
  const created: string[] = [];
  const adds: string[] = [];
  const gauges = new Map<string, (result: { observe: Observe }) => void>();
  return { created, adds, gauges };
});

vi.mock('@repo/telemetry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@repo/telemetry')>();
  return {
    ...actual,
    getTelemetryMeter: () => ({
      createCounter: (name: string) => {
        rec.created.push(`counter ${name}`);
        return { add: (value: number) => void rec.adds.push(`${name} +${value}`) };
      },
      createObservableGauge: (name: string) => {
        rec.created.push(`gauge ${name}`);
        return {
          addCallback: (callback: (result: { observe: Observe }) => void) => void rec.gauges.set(name, callback),
        };
      },
    }),
  };
});

function makeLogger() {
  return { info: vi.fn<DhcpLogger['info']>(), warn: vi.fn<DhcpLogger['warn']>(), error: vi.fn<DhcpLogger['error']>() };
}

function collect(name: string): Array<[number, Record<string, unknown> | undefined]> {
  const seen: Array<[number, Record<string, unknown> | undefined]> = [];
  rec.gauges.get(name)?.({ observe: (value, attrs) => void seen.push([value, attrs]) });
  return seen;
}

describe('DHCP manager telemetry', () => {
  beforeEach(() => {
    rec.created.length = 0;
    rec.adds.length = 0;
    rec.gauges.clear();
  });

  it('creates proxy_refusals, then leases_active, then pool_size', () => {
    createPxeObserver({ logger: makeLogger() });
    registerSubnetGauges(() => []);

    expect(rec.created).toEqual([
      'counter brokkr.dhcp.proxy_refusals',
      'gauge brokkr.dhcp.leases_active',
      'gauge brokkr.dhcp.pool_size',
    ]);
  });

  it('counts every allowlist refusal but warns once per MAC, and records decisions and leases', async () => {
    const logger = makeLogger();
    const recordPxeDecision = vi.fn(async () => undefined);
    const recordClientLease = vi.fn(async () => undefined);
    const observer = createPxeObserver({ logger, recordPxeDecision, recordClientLease });

    observer.onDecision('aa:bb:cc:dd:ee:01', 'refused-allowlist', 'PROXY');
    observer.onDecision('aa:bb:cc:dd:ee:01', 'refused-allowlist', 'PROXY');
    observer.onClientLease?.('aa:bb:cc:dd:ee:01', 'leased', 'AUTHORITATIVE', '10.0.0.5');

    expect(rec.adds).toEqual(['brokkr.dhcp.proxy_refusals +1', 'brokkr.dhcp.proxy_refusals +1']);
    expect(logger.warn.mock.calls.length + logger.error.mock.calls.length).toBe(1);
    expect(recordPxeDecision).toHaveBeenCalledTimes(2);
    expect(recordPxeDecision).toHaveBeenCalledWith(
      'aa:bb:cc:dd:ee:01',
      'refused-allowlist',
      'PROXY',
      expect.any(Number),
    );
    expect(recordClientLease).toHaveBeenCalledWith(
      'aa:bb:cc:dd:ee:01',
      'leased',
      'AUTHORITATIVE',
      '10.0.0.5',
      expect.any(Number),
    );
  });

  it('reads the subnets at collection time', () => {
    let subnets: GaugedSubnet[] = [];
    registerSubnetGauges(() => subnets);
    expect(collect('brokkr.dhcp.leases_active')).toEqual([]);

    subnets = [{ cidr: '10.0.0.0/24', poolSize: 11, activeLeaseCount: () => 3 }];

    expect(collect('brokkr.dhcp.leases_active')).toEqual([[3, { subnet: '10.0.0.0/24' }]]);
    expect(collect('brokkr.dhcp.pool_size')).toEqual([[11, { subnet: '10.0.0.0/24' }]]);
  });
});
