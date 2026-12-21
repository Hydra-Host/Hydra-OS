// proves the dispatcher's boot port is derived from the token service and the auth config
import { describe, expect, it, vi } from 'vitest';

import { buildSessionBootPort } from '../session-boot.adapter';

const config = { sessionIntegrityMode: 'enforce', allowUnboundSessions: false } as const;

const NOW = new Date('2026-12-18T12:00:00Z');
const liveBoot = { bootId: 'b-1', planId: 'plan-1', revoked: false };
const intent = (notAfter: string) => ({ kind: 'provision' as const, plan_id: 'plan-9', not_after: notAfter });

describe('buildSessionBootPort', () => {
  it('carries the mode and the unbound-session switch of the config', () => {
    const port = buildSessionBootPort({ currentBoot: vi.fn() }, { sessionIntegrityMode: 'observe', allowUnboundSessions: true });

    expect(port.mode).toBe('observe');
    expect(port.allowUnboundSessions).toBe(true);
  });

  it('maps a live token to its boot id with no intent plan', async () => {
    const currentBoot = vi.fn(async () => ({ bootId: 'b-1', planId: 'plan-1', revoked: false }));
    const port = buildSessionBootPort({ currentBoot }, config);

    await expect(port.expectedBoot('dev-1')).resolves.toEqual({ bootId: 'b-1', intentPlanId: null, revoked: false });
    expect(currentBoot).toHaveBeenCalledWith('dev-1');
  });

  it('maps a revoked token to revoked', async () => {
    const port = buildSessionBootPort(
      { currentBoot: vi.fn(async () => ({ bootId: null, planId: null, revoked: true })) },
      config,
    );

    await expect(port.expectedBoot('dev-1')).resolves.toEqual({ bootId: null, intentPlanId: null, revoked: true });
  });

  it('maps no token to null', async () => {
    const port = buildSessionBootPort({ currentBoot: vi.fn(async () => null) }, config);

    await expect(port.expectedBoot('dev-1')).resolves.toBeNull();
  });

  it('lets a lookup failure reach the caller', async () => {
    const port = buildSessionBootPort({ currentBoot: vi.fn(async () => Promise.reject(new Error('redis down'))) }, config);

    await expect(port.expectedBoot('dev-1')).rejects.toThrow('redis down');
  });

  it('returns the plan id of a live intent as intentPlanId', async () => {
    const readBootIntent = vi.fn(async () => intent('2026-12-18T12:05:00Z'));
    const port = buildSessionBootPort({ currentBoot: vi.fn(async () => liveBoot) }, config, readBootIntent, () => NOW);

    await expect(port.expectedBoot('dev-1')).resolves.toEqual({ bootId: 'b-1', intentPlanId: 'plan-9', revoked: false });
    expect(readBootIntent).toHaveBeenCalledWith('dev-1');
  });

  it('returns intentPlanId null when the intent is past not_after', async () => {
    const readBootIntent = vi.fn(async () => intent('2026-12-18T11:59:59Z'));
    const port = buildSessionBootPort({ currentBoot: vi.fn(async () => liveBoot) }, config, readBootIntent, () => NOW);

    await expect(port.expectedBoot('dev-1')).resolves.toMatchObject({ intentPlanId: null });
  });

  it('returns intentPlanId null when the device has no intent', async () => {
    const port = buildSessionBootPort(
      { currentBoot: vi.fn(async () => liveBoot) },
      config,
      vi.fn(async () => null),
      () => NOW,
    );

    await expect(port.expectedBoot('dev-1')).resolves.toMatchObject({ intentPlanId: null });
  });

  it('returns intentPlanId null with no reader', async () => {
    const port = buildSessionBootPort({ currentBoot: vi.fn(async () => liveBoot) }, config);

    await expect(port.expectedBoot('dev-1')).resolves.toMatchObject({ intentPlanId: null });
  });

  it('does not call the reader for a revoked device or for a device with no token', async () => {
    const readBootIntent = vi.fn(async () => intent('2026-12-18T12:05:00Z'));
    const revoked = buildSessionBootPort(
      { currentBoot: vi.fn(async () => ({ bootId: null, planId: null, revoked: true })) },
      config,
      readBootIntent,
    );
    const none = buildSessionBootPort({ currentBoot: vi.fn(async () => null) }, config, readBootIntent);

    await revoked.expectedBoot('dev-1');
    await none.expectedBoot('dev-1');

    expect(readBootIntent).not.toHaveBeenCalled();
  });

  it('rejects when the intent reader throws', async () => {
    const port = buildSessionBootPort(
      { currentBoot: vi.fn(async () => liveBoot) },
      config,
      vi.fn(async () => Promise.reject(new Error('redis down'))),
    );

    await expect(port.expectedBoot('dev-1')).rejects.toThrow('redis down');
  });
});
