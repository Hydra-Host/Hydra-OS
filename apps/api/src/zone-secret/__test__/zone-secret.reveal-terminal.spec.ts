// Proves a zone reveal poll ends in `unavailable` once delivered or past the deadline, so no poll stays pending forever.
import { DeviceSecretKind, ZoneSecretPurpose } from '@repo/database';
import { Buffer } from 'node:buffer';
import { revealRedisFake } from 'src/device-secret/__test__/reveal-redis.fake';
import {
  REVEAL_DEADLINE_SECONDS,
  deriveStashKey,
  encryptStash,
  revealConsumedKey,
  revealStashAad,
  revealStashKey,
} from 'src/device-secret/reveal-stash.crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { zoneSecretAadDeviceId } from '../zone-secret-aad';
import { ZoneSecretService } from '../zone-secret.service';

const ZONE_ID = '00000000-0000-0000-0000-111111111111';
const AAD_ID = zoneSecretAadDeviceId(ZONE_ID);
const REQUEST_ID = '44444444-4444-4444-8444-444444444444';
const ACTOR = { userId: 'dcc-owner', email: 'dcc-owner@hydrahost.test' };
const HUB_PRIV = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');
const SECRET = { community: 'dummy-community' };

const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000);

function build() {
  const findFirst = vi.fn();
  const requestedAt = (createdAt: Date) =>
    findFirst.mockResolvedValue({
      actor: ACTOR.userId,
      createdAt,
      zoneSecretPurpose: ZoneSecretPurpose.SNMP_DEFAULT,
      kind: DeviceSecretKind.USER,
      version: 2,
    });
  requestedAt(secondsAgo(1));
  const store = new Map<string, string>();
  const audit = { record: vi.fn(), hasUserTerminalReveal: vi.fn().mockResolvedValue(true) };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new ZoneSecretService(
    { deviceSecretAuditEvent: { findFirst } } as never,
    { privateKey: HUB_PRIV } as never,
    {} as never,
    audit as never,
    revealRedisFake(store) as never,
    {} as never,
    logger as never,
    {} as never,
  );
  const stash = () =>
    store.set(
      revealStashKey(AAD_ID, REQUEST_ID),
      encryptStash(deriveStashKey(HUB_PRIV), Buffer.from(JSON.stringify(SECRET)), revealStashAad(AAD_ID, REQUEST_ID)),
    );
  const poll = () => service.getRevealStatusFor(ACTOR, ZONE_ID, REQUEST_ID);
  return { store, audit, logger, stash, poll, requestedAt };
}

describe('zone reveal poll terminal states', () => {
  let ctx: ReturnType<typeof build>;
  beforeEach(() => {
    ctx = build();
  });

  it('answers pending, then ready once, then unavailable on every later poll', async () => {
    expect(await ctx.poll()).toEqual({ status: 'pending', secret: null });
    ctx.stash();
    expect(await ctx.poll()).toEqual({ status: 'ready', secret: SECRET });
    expect(await ctx.poll()).toEqual({ status: 'unavailable', secret: null });
    expect(await ctx.poll()).toEqual({ status: 'unavailable', secret: null });
  });

  it('stays unavailable after the consumed marker lapses, because the deadline has passed', async () => {
    ctx.stash();
    await ctx.poll();
    ctx.store.delete(revealConsumedKey(AAD_ID, REQUEST_ID));
    ctx.requestedAt(secondsAgo(REVEAL_DEADLINE_SECONDS + 1));

    expect(await ctx.poll()).toEqual({ status: 'unavailable', secret: null });
  });

  it('answers unavailable with no stash past the deadline and pending inside it', async () => {
    ctx.requestedAt(secondsAgo(REVEAL_DEADLINE_SECONDS + 1));
    expect(await ctx.poll()).toEqual({ status: 'unavailable', secret: null });

    const fresh = build();
    fresh.requestedAt(secondsAgo(10));
    expect(await fresh.poll()).toEqual({ status: 'pending', secret: null });
  });

  it('discards a stash written after the deadline and answers unavailable', async () => {
    ctx.requestedAt(secondsAgo(REVEAL_DEADLINE_SECONDS + 1));
    ctx.stash();

    expect(await ctx.poll()).toEqual({ status: 'unavailable', secret: null });
    expect(ctx.store.has(revealStashKey(AAD_ID, REQUEST_ID))).toBe(false);
    expect(ctx.audit.record).not.toHaveBeenCalled();
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('passed its deadline'));
  });
});
