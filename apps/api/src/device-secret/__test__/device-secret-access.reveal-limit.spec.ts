// Proves the delegated device reveal refuses over the limit before it audits or enqueues, and runs the limit check and
// the REVEAL_REQUESTED insert in one transaction.
import { ForbiddenException, HttpException } from '@nestjs/common';
import { DeviceSecretKind, DeviceSecretPurpose } from '@repo/database';
import { Buffer } from 'node:buffer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceSecretAccessService } from '../device-secret-access.service';
import { revealRedisFake } from './reveal-redis.fake';

const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const GRANT_ID = '55555555-5555-4555-8555-555555555555';
const ACTOR = { userId: 'user-1', email: 'user-1@hydrahost.test' };
const SEALED = {
  zoneId: 'zone-1',
  zoneKeyId: 'zk-1',
  deviceId: DEVICE_ID,
  purpose: DeviceSecretPurpose.MGMT_ADMIN,
  kind: DeviceSecretKind.USER,
  keyGen: 2,
  ephPub: 'AAAA',
  ciphertext: 'BBBB',
  tag: 'CCCC',
};
const REFUSED_LIMIT = {
  allowed: false,
  reason: 'REVEAL_LIMIT',
  devicesInWindow: 10,
  limit: 10,
  windowMinutes: 10,
} as const;

function build() {
  const tx = { marker: 'tx' };
  const prisma = {
    device: { findUnique: vi.fn().mockResolvedValue({ id: DEVICE_ID, deletedAt: null }) },
    $transaction: vi.fn(async (callback: (client: unknown) => unknown) => callback(tx)),
  };
  const deviceSecretService = { getRevealableVersion: vi.fn().mockResolvedValue(SEALED) };
  const zctrlQueue = { enqueueSagaJob: vi.fn() };
  const audit = { record: vi.fn() };
  const eventLog = { record: vi.fn() };
  const revealLimit = { check: vi.fn().mockResolvedValue({ allowed: true, grantId: null }) };
  const contextService = {
    organizationId: 'org-1',
    actorFields: vi.fn().mockReturnValue({}),
    requestFields: vi.fn().mockReturnValue({}),
    finalizeIntents: vi.fn(),
  };
  const access = new DeviceSecretAccessService(
    deviceSecretService as never,
    contextService as never,
    prisma as never,
    revealRedisFake(new Map()) as never,
    zctrlQueue as never,
    { privateKey: Buffer.from('0123456789abcdef0123456789abcdef', 'utf8') } as never,
    audit as never,
    {} as never,
    eventLog as never,
    {} as never,
    { hubTabEnabled: () => true } as never,
    revealLimit as never,
    { log: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
  );
  return { access, tx, prisma, deviceSecretService, zctrlQueue, audit, eventLog, revealLimit };
}

const reveal = (ctx: ReturnType<typeof build>, grantId?: string) =>
  ctx.access.requestRevealFor(ACTOR, DEVICE_ID, 'MGMT_ADMIN', 2, { grantId });

describe('device reveal limit', () => {
  let ctx: ReturnType<typeof build>;

  beforeEach(() => {
    ctx = build();
  });

  it('refuses with 429, writes a DENIED event and no audit row, and enqueues nothing', async () => {
    ctx.revealLimit.check.mockResolvedValue(REFUSED_LIMIT);

    const error = await reveal(ctx).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(HttpException);
    expect(error).toMatchObject({
      status: 429,
      message: 'Reveal limit reached: 10 devices in 10 minutes. A larger reveal needs an approved bulk grant.',
    });
    expect(ctx.eventLog.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actionKey: 'device-secret.reveal-requested',
        outcome: 'DENIED',
        errorCode: 'REVEAL_LIMIT',
        targetId: DEVICE_ID,
      }),
    );
    expect(ctx.audit.record).not.toHaveBeenCalled();
    expect(ctx.zctrlQueue.enqueueSagaJob).not.toHaveBeenCalled();
  });

  it('refuses a bad grant with 403 and the error code GRANT_INVALID', async () => {
    ctx.revealLimit.check.mockResolvedValue({ ...REFUSED_LIMIT, reason: 'GRANT_INVALID', devicesInWindow: 0 });

    await expect(reveal(ctx, GRANT_ID)).rejects.toBeInstanceOf(ForbiddenException);

    expect(ctx.eventLog.record).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'DENIED', errorCode: 'GRANT_INVALID' }),
    );
    expect(ctx.zctrlQueue.enqueueSagaJob).not.toHaveBeenCalled();
  });

  it('stores the grant id on the audit row and the event row', async () => {
    ctx.revealLimit.check.mockResolvedValue({ allowed: true, grantId: GRANT_ID });

    await reveal(ctx, GRANT_ID);

    expect(ctx.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'REVEAL_REQUESTED', grantId: GRANT_ID }),
      ctx.tx,
    );
    expect(ctx.eventLog.record).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ grantId: GRANT_ID }) }),
    );
  });

  it('runs the check and the audit insert in one transaction, after the version lookup', async () => {
    await reveal(ctx);

    expect(ctx.prisma.$transaction).toHaveBeenCalledOnce();
    expect(ctx.revealLimit.check).toHaveBeenCalledWith(
      expect.objectContaining({ actorUserId: ACTOR.userId, deviceId: DEVICE_ID, zoneId: 'zone-1' }),
      ctx.tx,
    );
    const lookup = ctx.deviceSecretService.getRevealableVersion.mock.invocationCallOrder[0];
    const checked = ctx.revealLimit.check.mock.invocationCallOrder[0];
    const audited = ctx.audit.record.mock.invocationCallOrder[0];
    expect(lookup).toBeLessThan(checked);
    expect(checked).toBeLessThan(audited);
  });

  it('counts the same actor when the same caller reveals device after device', async () => {
    ctx.revealLimit.check.mockResolvedValueOnce({ allowed: true, grantId: null });
    for (let index = 0; index < 10; index++) await reveal(ctx);
    ctx.revealLimit.check.mockResolvedValue(REFUSED_LIMIT);

    await expect(reveal(ctx)).rejects.toMatchObject({ status: 429 });

    expect(ctx.revealLimit.check).toHaveBeenCalledTimes(11);
    for (const [input] of ctx.revealLimit.check.mock.calls) {
      expect(input).toEqual(expect.objectContaining({ actorUserId: ACTOR.userId }));
    }
  });
});
