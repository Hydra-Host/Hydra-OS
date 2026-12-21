import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretRevealLimitService } from '../secret-reveal-limit.service';

const DEVICE_ID = 'device-1';
const ZONE_ID = 'zone-1';
const GRANT_ID = 'grant-1';
const NOW = new Date('2026-12-18T12:00:00Z');

function build(config = { limitDevices: 10, windowMinutes: 10 }) {
  const calls: string[] = [];
  const tx = {
    $executeRaw: vi.fn(async () => {
      calls.push('lock');
      return 1;
    }),
    deviceSecretAuditEvent: {
      findMany: vi.fn(async () => {
        calls.push('read');
        return [] as { deviceId: string }[];
      }),
    },
    secretRevealGrant: { findUnique: vi.fn() },
  };
  const service = new SecretRevealLimitService(config as never);
  const check = (grantId?: string) =>
    service.check({ actorUserId: 'user-1', deviceId: DEVICE_ID, zoneId: ZONE_ID, grantId }, tx as never);
  return { tx, calls, check };
}

const rows = (count: number) => Array.from({ length: count }, (_, index) => ({ deviceId: `other-${index}` }));

const grant = (overrides: Record<string, unknown> = {}) => ({
  zoneId: ZONE_ID,
  requestedById: 'user-1',
  approvedById: 'user-2',
  approvedAt: new Date(NOW.getTime() - 60_000),
  expiresAt: new Date(NOW.getTime() + 3_600_000),
  revokedAt: null,
  ...overrides,
});

describe('SecretRevealLimitService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it('allows the reveal when fewer than 10 other devices of the zone are in the window', async () => {
    const ctx = build();
    ctx.tx.deviceSecretAuditEvent.findMany.mockResolvedValueOnce(rows(9));

    expect(await ctx.check()).toEqual({ allowed: true, grantId: null });
  });

  it('refuses the eleventh device', async () => {
    const ctx = build();
    ctx.tx.deviceSecretAuditEvent.findMany.mockResolvedValueOnce(rows(10));

    expect(await ctx.check()).toEqual({
      allowed: false,
      reason: 'REVEAL_LIMIT',
      devicesInWindow: 10,
      limit: 10,
      windowMinutes: 10,
    });
  });

  it('takes the lock of the actor and the zone before it reads', async () => {
    const ctx = build();

    await ctx.check();

    expect(ctx.tx.$executeRaw).toHaveBeenCalledOnce();
    expect(ctx.calls).toEqual(['lock', 'read']);
    const values = ctx.tx.$executeRaw.mock.calls[0].slice(1);
    expect(values).toEqual([`reveal-limit:user-1:${ZONE_ID}`]);
  });

  it('excludes the requested device from the count', async () => {
    const ctx = build();

    await ctx.check();

    expect(ctx.tx.deviceSecretAuditEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          event: 'REVEAL_REQUESTED',
          actorType: 'USER',
          actor: 'user-1',
          deviceId: { not: DEVICE_ID },
        }),
        distinct: ['deviceId'],
        take: 10,
      }),
    );
  });

  it('rows of another zone do not hide rows of this zone', async () => {
    const ctx = build();

    await ctx.check();

    expect(ctx.tx.deviceSecretAuditEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ payload: { path: ['zoneId'], equals: ZONE_ID } }),
      }),
    );
  });

  it('reads rows from the window start only', async () => {
    const ctx = build();

    await ctx.check();

    expect(ctx.tx.deviceSecretAuditEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ createdAt: { gte: new Date('2026-12-18T11:50:00Z') } }),
      }),
    );
  });

  it('skips the lock and the count when the limit is 0', async () => {
    const ctx = build({ limitDevices: 0, windowMinutes: 10 });

    expect(await ctx.check()).toEqual({ allowed: true, grantId: null });
    expect(ctx.tx.$executeRaw).not.toHaveBeenCalled();
    expect(ctx.tx.deviceSecretAuditEvent.findMany).not.toHaveBeenCalled();
  });

  it('allows a reveal over the limit under a valid grant', async () => {
    const ctx = build();
    ctx.tx.secretRevealGrant.findUnique.mockResolvedValue(grant());

    expect(await ctx.check(GRANT_ID)).toEqual({ allowed: true, grantId: GRANT_ID });
    expect(ctx.tx.deviceSecretAuditEvent.findMany).not.toHaveBeenCalled();
  });

  it.each([
    ['a grant that does not exist', null],
    ['a grant that is not approved', grant({ approvedAt: null })],
    ['a grant with no approver', grant({ approvedById: null })],
    ['a grant approved by its requester', grant({ approvedById: 'user-1' })],
    ['a grant with no end time', grant({ expiresAt: null })],
    ['a grant that has expired', grant({ expiresAt: new Date(NOW.getTime() - 1000) })],
    ['a grant that was revoked', grant({ revokedAt: new Date(NOW.getTime() - 1000) })],
    ['a grant of another zone', grant({ zoneId: 'zone-2' })],
    ['a grant that a caller cannot use for another person', grant({ requestedById: 'user-9' })],
  ])('refuses %s', async (_label, row) => {
    const ctx = build();
    ctx.tx.secretRevealGrant.findUnique.mockResolvedValue(row);

    expect(await ctx.check(GRANT_ID)).toMatchObject({ allowed: false, reason: 'GRANT_INVALID' });
  });
});
