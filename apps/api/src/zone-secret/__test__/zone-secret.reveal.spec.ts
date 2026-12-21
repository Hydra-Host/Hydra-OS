import { ConflictException, NotFoundException } from '@nestjs/common';
import { DeviceSecretKind, ZoneSecretPurpose } from '@repo/database';
import { Buffer } from 'node:buffer';
import { revealRedisFake } from 'src/device-secret/__test__/reveal-redis.fake';
import {
  REVEAL_DEADLINE_SECONDS,
  deriveStashKey,
  encryptStash,
  revealStashAad,
  revealStashKey,
} from 'src/device-secret/reveal-stash.crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ZoneSecretService } from '../zone-secret.service';

const ZONE_ID = '00000000-0000-0000-0000-111111111111';
const AAD_ID = `zone-${ZONE_ID}`;
const REQUEST_ID = '44444444-4444-4444-8444-444444444444';
const ACTOR = { userId: 'dcc-owner', email: 'dcc-owner@hydrahost.test', apiKeyId: 'dcc-key' };
const HUB_PRIV = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');
const ROW = {
  id: 'zs-1',
  zoneId: ZONE_ID,
  purpose: ZoneSecretPurpose.SNMP_DEFAULT,
  kind: DeviceSecretKind.USER,
  version: 2,
  ephPub: Buffer.from('eph'),
  ciphertext: Buffer.from('ct'),
  tag: Buffer.from('tag'),
  zoneKeyId: 'zk-1',
  keyGen: 3,
  invalidatedAt: null,
};

function build() {
  const redisStore = new Map<string, string>();
  const prisma = {
    zone: { findUnique: vi.fn().mockResolvedValue({ id: ZONE_ID, deletedAt: null }) },
    zoneSecret: { findUnique: vi.fn().mockResolvedValue(ROW), findMany: vi.fn().mockResolvedValue([]) },
    deviceSecretAuditEvent: {
      findFirst: vi.fn().mockResolvedValue({
        actor: ACTOR.userId,
        createdAt: new Date(),
        zoneSecretPurpose: ROW.purpose,
        kind: ROW.kind,
        version: ROW.version,
      }),
    },
    $transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb(prisma)),
  };
  const audit = { record: vi.fn(), hasUserTerminalReveal: vi.fn().mockResolvedValue(false) };
  const zctrlQueue = { enqueueSagaJob: vi.fn() };
  const redis = revealRedisFake(redisStore);
  const service = new ZoneSecretService(
    prisma as never,
    { privateKey: HUB_PRIV } as never,
    { findEnrollmentByZoneId: vi.fn().mockResolvedValue({ id: 'zk-1', generation: 3 }) } as never,
    audit as never,
    redis as never,
    zctrlQueue as never,
    { log: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    {} as never,
  );
  const stash = (secret: Record<string, string>, aadRequestId = REQUEST_ID) =>
    redisStore.set(
      revealStashKey(AAD_ID, REQUEST_ID),
      encryptStash(deriveStashKey(HUB_PRIV), Buffer.from(JSON.stringify(secret)), revealStashAad(AAD_ID, aadRequestId)),
    );
  return { service, prisma, audit, zctrlQueue, stash };
}

describe('zone-secret reveal', () => {
  let ctx: ReturnType<typeof build>;

  beforeEach(() => {
    ctx = build();
  });

  it('audits a zone-scoped REVEAL_REQUESTED and queues the blob under the zone AAD device id', async () => {
    const { requestId } = await ctx.service.requestRevealFor(ACTOR, ZONE_ID, ROW.purpose, 2);

    expect(ctx.audit.record).toHaveBeenCalledWith(
      {
        zoneId: ZONE_ID,
        event: 'REVEAL_REQUESTED',
        zoneSecretPurpose: ROW.purpose,
        kind: ROW.kind,
        version: 2,
        requestId,
        actor: { type: 'USER', id: ACTOR.userId, ip: undefined, userAgent: undefined, onBehalfOf: null },
        payload: { keyGen: 3, apiKeyId: ACTOR.apiKeyId },
      },
      ctx.prisma,
    );
    expect(ctx.zctrlQueue.enqueueSagaJob).toHaveBeenCalledWith(
      ZONE_ID,
      'secret_reveal',
      requestId,
      {
        request_id: requestId,
        device_id: AAD_ID,
        secret: {
          zoneId: ZONE_ID,
          zoneKeyId: 'zk-1',
          deviceId: AAD_ID,
          purpose: ROW.purpose,
          kind: ROW.kind,
          keyGen: 3,
          ephPub: ROW.ephPub.toString('base64'),
          ciphertext: ROW.ciphertext.toString('base64'),
          tag: ROW.tag.toString('base64'),
        },
      },
      AAD_ID,
    );
  });

  it('refuses a version sealed to a superseded zone key with 409 and queues nothing', async () => {
    ctx.prisma.zoneSecret.findUnique.mockResolvedValue({ ...ROW, keyGen: 2 });

    await expect(ctx.service.requestRevealFor(ACTOR, ZONE_ID, ROW.purpose, 2)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(ctx.zctrlQueue.enqueueSagaJob).not.toHaveBeenCalled();
  });

  it('answers 404 for a version that was never written', async () => {
    ctx.prisma.zoneSecret.findUnique.mockResolvedValue(null);

    await expect(ctx.service.requestRevealFor(ACTOR, ZONE_ID, ROW.purpose, 9)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('hands the plaintext to the requester once and records a zone-scoped REVEAL_DELIVERED', async () => {
    ctx.stash({ community: 'zbx-community' });

    expect(await ctx.service.getRevealStatusFor(ACTOR, ZONE_ID, REQUEST_ID)).toEqual({
      status: 'ready',
      secret: { community: 'zbx-community' },
    });
    expect(await ctx.service.getRevealStatusFor(ACTOR, ZONE_ID, REQUEST_ID)).toEqual({
      status: 'unavailable',
      secret: null,
    });
    expect(ctx.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        zoneId: ZONE_ID,
        event: 'REVEAL_DELIVERED',
        zoneSecretPurpose: ROW.purpose,
        actor: expect.objectContaining({ type: 'USER', id: ACTOR.userId }),
      }),
    );
  });

  it('writes REVEAL_FAILED when the reveal passed its deadline, once', async () => {
    const row = {
      actor: ACTOR.userId,
      createdAt: new Date(Date.now() - (REVEAL_DEADLINE_SECONDS + 1) * 1000),
      zoneSecretPurpose: ROW.purpose,
      kind: ROW.kind,
      version: ROW.version,
    };
    let terminal = false;
    ctx.prisma.deviceSecretAuditEvent.findFirst.mockResolvedValue(row);
    ctx.audit.hasUserTerminalReveal.mockImplementation(async () => terminal);
    ctx.audit.record.mockImplementation(async () => {
      terminal = true;
    });

    await ctx.service.getRevealStatusFor(ACTOR, ZONE_ID, REQUEST_ID);
    await ctx.service.getRevealStatusFor(ACTOR, ZONE_ID, REQUEST_ID);

    expect(ctx.audit.record).toHaveBeenCalledOnce();
    expect(ctx.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ zoneId: ZONE_ID, event: 'REVEAL_FAILED', payload: { cause: 'EXPIRED' } }),
    );
  });

  it('writes REVEAL_FAILED and never REVEAL_DELIVERED when the stash is unreadable', async () => {
    ctx.prisma.deviceSecretAuditEvent.findFirst.mockImplementation(async (args: { where: { event: unknown } }) =>
      args.where.event === 'REVEAL_REQUESTED'
        ? {
            actor: ACTOR.userId,
            createdAt: new Date(),
            zoneSecretPurpose: ROW.purpose,
            kind: ROW.kind,
            version: ROW.version,
          }
        : null,
    );
    ctx.stash({ community: 'x' }, 'other-request');

    expect(await ctx.service.getRevealStatusFor(ACTOR, ZONE_ID, REQUEST_ID)).toEqual({
      status: 'unavailable',
      secret: null,
    });
    expect(ctx.audit.record).toHaveBeenCalledOnce();
    expect(ctx.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'REVEAL_FAILED', payload: { cause: 'STASH_UNREADABLE' } }),
    );
  });

  it('hides the reveal from another operator-org caller and leaves the stash for the requester', async () => {
    ctx.stash({ community: 'zbx-community' });

    await expect(
      ctx.service.getRevealStatusFor({ userId: 'someone-else', email: 'x@hydrahost.test' }, ZONE_ID, REQUEST_ID),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await ctx.service.getRevealStatusFor(ACTOR, ZONE_ID, REQUEST_ID)).toMatchObject({ status: 'ready' });
  });

  it('does not treat a device reveal id as a zone reveal', async () => {
    ctx.prisma.deviceSecretAuditEvent.findFirst.mockResolvedValue({
      actor: ACTOR.userId,
      zoneSecretPurpose: null,
      kind: ROW.kind,
      version: 1,
    });

    await expect(ctx.service.getRevealStatusFor(ACTOR, ZONE_ID, REQUEST_ID)).rejects.toBeInstanceOf(NotFoundException);
  });
});
