// Proves a device reveal poll ends in `unavailable` once delivered or past the deadline, on the hub session route and
// the delegated route, and that the session route 404s a foreign or unknown request without consuming its stash.
import { NotFoundException } from '@nestjs/common';
import { DeviceSecretKind, DeviceSecretPurpose } from '@repo/database';
import { Buffer } from 'node:buffer';
import { AuthType } from 'src/auth/identity-context';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceSecretAccessService } from '../device-secret-access.service';
import {
  REVEAL_DEADLINE_SECONDS,
  deriveStashKey,
  encryptStash,
  revealConsumedKey,
  revealStashAad,
  revealStashKey,
} from '../reveal-stash.crypto';
import { revealRedisFake } from './reveal-redis.fake';

const DEVICE_ID = 'dev-1';
const REQUEST_ID = 'req-terminal';
const USER_ID = 'user-1';
const ACTOR = { userId: USER_ID, email: 'a@b.c' };
const HUB_PRIV = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');
const SECRET = { user: 'admin', pass: 'dummy-pass' };

const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000);

function build() {
  const contextService = {
    userId: USER_ID,
    organizationId: 'org-1',
    identity: { authType: AuthType.Session },
    requirePermission: vi.fn(),
    buildAuditPayload: vi.fn().mockReturnValue({ triggeredByEmail: 'a@b.c' }),
    actorFields: vi.fn().mockReturnValue({}),
    requestFields: vi.fn().mockReturnValue({}),
    finalizeIntents: vi.fn(),
  };
  let requestRow: Record<string, unknown> | null = {
    actor: USER_ID,
    createdAt: secondsAgo(1),
    purpose: DeviceSecretPurpose.BMC,
    kind: DeviceSecretKind.USER,
    version: 7,
  };
  let terminalWritten = false;
  const findFirst = vi.fn(async () => requestRow);
  const prisma = { deviceSecretAuditEvent: { findFirst } };
  const store = new Map<string, string>();
  const redis = revealRedisFake(store);
  const audit = {
    record: vi.fn(async (input: { event: string }) => {
      if (input.event === 'REVEAL_FAILED' || input.event === 'REVEAL_DELIVERED') terminalWritten = true;
    }),
    hasUserTerminalReveal: vi.fn(async () => terminalWritten),
  };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new DeviceSecretAccessService(
    {} as never,
    contextService as never,
    prisma as never,
    redis as never,
    {} as never,
    { privateKey: HUB_PRIV } as never,
    audit as never,
    {} as never,
    { record: vi.fn().mockResolvedValue(undefined) } as never,
    {} as never,
    { hubTabEnabled: () => true } as never,
    {} as never,
    logger as never,
  );
  const stash = () =>
    store.set(
      revealStashKey(DEVICE_ID, REQUEST_ID),
      encryptStash(
        deriveStashKey(HUB_PRIV),
        Buffer.from(JSON.stringify(SECRET), 'utf8'),
        revealStashAad(DEVICE_ID, REQUEST_ID),
      ),
    );
  const requestedAt = (createdAt: Date, actor = USER_ID) => {
    requestRow = { actor, createdAt, purpose: DeviceSecretPurpose.BMC, kind: null, version: 7 };
  };
  const unknownRequest = () => {
    requestRow = null;
  };
  return { service, store, redis, audit, logger, stash, requestedAt, unknownRequest };
}

const routes = {
  session: (ctx: ReturnType<typeof build>) => ctx.service.getRevealStatus(DEVICE_ID, REQUEST_ID),
  delegated: (ctx: ReturnType<typeof build>) => ctx.service.getRevealStatusFor(ACTOR, DEVICE_ID, REQUEST_ID),
};

describe.each(Object.entries(routes))('device reveal poll terminal states (%s route)', (_route, poll) => {
  let ctx: ReturnType<typeof build>;
  beforeEach(() => {
    ctx = build();
  });

  it('answers pending, then ready once, then unavailable on every later poll', async () => {
    expect(await poll(ctx)).toEqual({ status: 'pending', secret: null });
    ctx.stash();
    expect(await poll(ctx)).toEqual({ status: 'ready', secret: SECRET });
    expect(await poll(ctx)).toEqual({ status: 'unavailable', secret: null });
    expect(await poll(ctx)).toEqual({ status: 'unavailable', secret: null });
  });

  it('stays unavailable after the consumed marker lapses, because the deadline has passed', async () => {
    ctx.stash();
    await poll(ctx);
    ctx.store.delete(revealConsumedKey(DEVICE_ID, REQUEST_ID));
    ctx.requestedAt(secondsAgo(REVEAL_DEADLINE_SECONDS + 1));

    expect(await poll(ctx)).toEqual({ status: 'unavailable', secret: null });
  });

  it('answers unavailable with no stash past the deadline and pending inside it', async () => {
    ctx.requestedAt(secondsAgo(REVEAL_DEADLINE_SECONDS + 1));
    expect(await poll(ctx)).toEqual({ status: 'unavailable', secret: null });
    expect(ctx.audit.record).toHaveBeenCalledOnce();
    expect(ctx.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'REVEAL_FAILED', payload: { cause: 'EXPIRED' } }),
    );

    const fresh = build();
    fresh.requestedAt(secondsAgo(10));
    expect(await poll(fresh)).toEqual({ status: 'pending', secret: null });
    expect(fresh.audit.record).not.toHaveBeenCalled();
  });

  it('records REVEAL_FAILED once when an expired reveal is polled twice', async () => {
    ctx.requestedAt(secondsAgo(REVEAL_DEADLINE_SECONDS + 1));

    await poll(ctx);
    await poll(ctx);

    expect(ctx.audit.record).toHaveBeenCalledOnce();
  });

  it('records an unreadable stash as REVEAL_FAILED and never as REVEAL_DELIVERED', async () => {
    ctx.store.set(revealStashKey(DEVICE_ID, REQUEST_ID), 'not-a-valid-stash');

    expect(await poll(ctx)).toEqual({ status: 'unavailable', secret: null });
    expect(ctx.audit.record).toHaveBeenCalledOnce();
    expect(ctx.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'REVEAL_FAILED', payload: { cause: 'STASH_UNREADABLE' } }),
    );
    expect(ctx.audit.record).not.toHaveBeenCalledWith(expect.objectContaining({ event: 'REVEAL_DELIVERED' }));
  });

  it('discards a stash written after the deadline and answers unavailable', async () => {
    ctx.requestedAt(secondsAgo(REVEAL_DEADLINE_SECONDS + 1));
    ctx.stash();

    expect(await poll(ctx)).toEqual({ status: 'unavailable', secret: null });
    expect(ctx.store.has(revealStashKey(DEVICE_ID, REQUEST_ID))).toBe(false);
    expect(ctx.audit.record).toHaveBeenCalledOnce();
    expect(ctx.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'REVEAL_FAILED', payload: { cause: 'EXPIRED' } }),
    );
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('passed its deadline'));
  });
});

describe('device reveal hub session route requester check', () => {
  it.each([
    ['unknown', null],
    ['foreign', 'someone-else'],
  ])('rejects an %s request id without consuming the stash', async (_label, actor) => {
    const ctx = build();
    ctx.stash();
    if (actor === null) ctx.unknownRequest();
    else ctx.requestedAt(secondsAgo(1), actor);

    await expect(ctx.service.getRevealStatus(DEVICE_ID, REQUEST_ID)).rejects.toBeInstanceOf(NotFoundException);
    expect(ctx.redis.eval).not.toHaveBeenCalled();

    ctx.requestedAt(secondsAgo(1));
    expect(await ctx.service.getRevealStatus(DEVICE_ID, REQUEST_ID)).toEqual({ status: 'ready', secret: SECRET });
  });
});
