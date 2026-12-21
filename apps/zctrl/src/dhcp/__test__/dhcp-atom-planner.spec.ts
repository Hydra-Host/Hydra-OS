// Proves DhcpAtomPlanner's plan kinds, that only settle() advances the fingerprint, and the 60 s warning latches.
// Atoms come from test-factories; interfaces, clock and logger are stubs.
import { describe, expect, it, vi } from 'vitest';

import { DhcpAtomPlanner } from '../dhcp-atom-planner.js';
import type { DhcpLogger } from '../dhcp-manager-types.js';
import { iface, makeAtom, type DhcpAtomValue, type NetworkInterface } from './test-factories.js';

const JOB = 'job-1';
const ETH0 = iface('eth0', '10.0.0.1');
const BACKOFF = 600;

function atom(overrides: Partial<DhcpAtomValue> = {}): DhcpAtomValue {
  return makeAtom({
    subnet: '10.0.0.0/24',
    pools: [{ start: '10.0.0.10', end: '10.0.0.20' }],
    routers: ['10.0.0.1'],
    ...overrides,
  });
}

function relayed(octet: number, relayAgentIp: string): DhcpAtomValue {
  return atom({
    subnet: `10.${octet}.0.0/24`,
    pools: [{ start: `10.${octet}.0.10`, end: `10.${octet}.0.20` }],
    routers: [`10.${octet}.0.1`],
    relay: { relayAgentIp },
  });
}

function setup(interfaces: NetworkInterface[] = [ETH0]) {
  const clock = { nowMs: 0 };
  const logger = {
    info: vi.fn<DhcpLogger['info']>(),
    warn: vi.fn<DhcpLogger['warn']>(),
    error: vi.fn<DhcpLogger['error']>(),
  };
  const resolveInterfaces = vi.fn(() => interfaces);
  const planner = new DhcpAtomPlanner({ logger, resolveInterfaces, nowMs: () => clock.nowMs });
  return { planner, logger, clock, resolveInterfaces };
}

describe('DhcpAtomPlanner', () => {
  it('tears down on empty atoms without resolving interfaces, then reports unchanged once settled', () => {
    const { planner, resolveInterfaces } = setup();

    const first = planner.plan(new Map(), BACKOFF, JOB);
    expect(first.kind).toBe('teardown');
    if (first.kind === 'teardown') planner.settle(first.settleFingerprint);

    expect(planner.plan(new Map(), BACKOFF, JOB)).toEqual({ kind: 'unchanged' });
    expect(resolveInterfaces).not.toHaveBeenCalled();
  });

  it('plans a build that only settle() turns into unchanged, and invalidate() re-plans', () => {
    const { planner } = setup();
    const atoms = new Map([['p1', atom()]]);

    const first = planner.plan(atoms, BACKOFF, JOB);
    expect(first).toMatchObject({ kind: 'build', fallbackMode: 'AUTHORITATIVE', relayed: [] });
    expect(planner.plan(atoms, BACKOFF, JOB).kind).toBe('build');

    if (first.kind === 'build') planner.settle(first.settleFingerprint);
    expect(planner.plan(atoms, BACKOFF, JOB)).toEqual({ kind: 'unchanged' });

    planner.invalidate();
    expect(planner.plan(atoms, BACKOFF, JOB).kind).toBe('build');
  });

  it('uses PROXY as the fallback mode only when every non-OFF atom is PROXY', () => {
    const { planner } = setup();

    expect(planner.plan(new Map([['p1', atom({ mode: 'PROXY', pools: [] })]]), BACKOFF, JOB)).toMatchObject({
      kind: 'build',
      fallbackMode: 'PROXY',
    });
    expect(
      planner.plan(
        new Map([
          ['p1', atom({ mode: 'PROXY', pools: [] })],
          ['r1', relayed(20, '192.0.2.1')],
        ]),
        BACKOFF,
        JOB,
      ),
    ).toMatchObject({ kind: 'build', fallbackMode: 'AUTHORITATIVE' });
  });

  it('withholds the fingerprint while a non-OFF atom is unmapped and keeps it for all-OFF teardown', () => {
    const { planner } = setup();
    const unmapped = atom({ subnet: '172.31.0.0/24', pools: [{ start: '172.31.0.10', end: '172.31.0.20' }] });

    expect(
      planner.plan(
        new Map([
          ['p1', atom()],
          ['p2', unmapped],
        ]),
        BACKOFF,
        JOB,
      ),
    ).toMatchObject({
      kind: 'build',
      settleFingerprint: null,
    });
    expect(planner.plan(new Map([['p2', unmapped]]), BACKOFF, JOB)).toEqual({
      kind: 'teardown',
      settleFingerprint: null,
    });
    const allOff = planner.plan(new Map([['p1', atom({ mode: 'OFF' })]]), BACKOFF, JOB);
    expect(allOff).toMatchObject({ kind: 'teardown', settleFingerprint: expect.any(String) });
  });

  it('keeps the engine when every subnet fails validation, warning once per 60 s per config', () => {
    const { planner, logger, clock } = setup();
    const bad = new Map([['p1', atom({ pools: [{ start: '10.9.9.10', end: '10.9.9.20' }] })]]);
    const allFail = (): number =>
      logger.warn.mock.calls.filter(
        ([message]) => message === 'DHCP atom pool validation dropped every subnet; keeping current engine',
      ).length;

    expect(planner.plan(bad, BACKOFF, JOB)).toEqual({ kind: 'keep' });
    clock.nowMs = 59_999;
    planner.plan(bad, BACKOFF, JOB);
    expect(allFail()).toBe(1);

    clock.nowMs = 60_000;
    planner.plan(bad, BACKOFF, JOB);
    expect(allFail()).toBe(2);
  });

  it('keeps the engine on a duplicate relay agent IP with a latched warning', () => {
    const { planner, logger, clock } = setup();
    const dup = new Map([
      ['r1', relayed(20, '192.0.2.1')],
      ['r2', relayed(30, '192.0.2.1')],
    ]);
    const message = 'DHCP atom config has duplicate relay agent IP 192.0.2.1; keeping current engine';

    expect(planner.plan(dup, BACKOFF, JOB)).toEqual({ kind: 'keep' });
    clock.nowMs = 30_000;
    expect(planner.plan(dup, BACKOFF, JOB)).toEqual({ kind: 'keep' });

    expect(logger.warn.mock.calls.filter(([m]) => m === message)).toHaveLength(1);
  });
});
