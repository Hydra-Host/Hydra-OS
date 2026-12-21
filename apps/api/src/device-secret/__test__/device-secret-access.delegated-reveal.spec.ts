import { BadRequestException, NotFoundException } from '@nestjs/common';
import { DeviceSecretKind, DeviceSecretPurpose } from '@repo/database';
import { Buffer } from 'node:buffer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceSecretAccessService } from '../device-secret-access.service';
import { HostPluginSealedSecrets } from '../host-plugin-sealed-secrets';
import { deriveStashKey, encryptStash, revealStashAad, revealStashKey } from '../reveal-stash.crypto';
import { revealRedisFake } from './reveal-redis.fake';

const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = '44444444-4444-4444-8444-444444444444';
const ACTOR = { userId: 'dcc-owner', email: 'dcc-owner@hydrahost.test', apiKeyId: 'dcc-key' };
const HUB_PRIV = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');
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

function build() {
  const redisStore = new Map<string, string>();
  const redis = revealRedisFake(redisStore);
  const requested = {
    actor: ACTOR.userId,
    createdAt: new Date(),
    purpose: SEALED.purpose,
    kind: SEALED.kind,
    version: 2,
  };
  const prisma = {
    device: { findUnique: vi.fn().mockResolvedValue({ id: DEVICE_ID, deletedAt: null }) },
    deviceSecretAuditEvent: { findFirst: vi.fn().mockResolvedValue(requested) },
    user: { findMany: vi.fn().mockResolvedValue([{ id: ACTOR.userId, email: ACTOR.email }]) },
    $transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb(prisma)),
  };
  const versionRow = (purpose: DeviceSecretPurpose, version: number) => ({
    version,
    purpose,
    kind: DeviceSecretKind.USER,
    createdAt: new Date('2026-11-03T00:00:00.000Z'),
    createdById: ACTOR.userId,
    invalidatedAt: null,
  });
  const deviceSecretService = {
    getRevealableVersion: vi.fn().mockResolvedValue(SEALED),
    listVersions: vi
      .fn()
      .mockResolvedValue([
        versionRow(DeviceSecretPurpose.BMC, 1),
        versionRow(DeviceSecretPurpose.MGMT_ADMIN, 2),
        versionRow(DeviceSecretPurpose.BMC_DEFAULT, 1),
      ]),
  };
  const zctrlQueue = { enqueueSagaJob: vi.fn() };
  const audit = { record: vi.fn(), hasUserTerminalReveal: vi.fn().mockResolvedValue(false) };
  const eventLog = { record: vi.fn() };
  const access = new DeviceSecretAccessService(
    deviceSecretService as never,
    {
      identity: { authType: 'session' },
      requirePermission: vi.fn(),
      organizationId: 'org-1',
      actorFields: vi.fn().mockReturnValue({}),
      requestFields: vi.fn().mockReturnValue({}),
      finalizeIntents: vi.fn(),
    } as never,
    prisma as never,
    redis as never,
    zctrlQueue as never,
    { privateKey: HUB_PRIV } as never,
    audit as never,
    {} as never,
    eventLog as never,
    {} as never,
    { hubTabEnabled: () => true } as never,
    { check: vi.fn().mockResolvedValue({ allowed: true, grantId: null }) } as never,
    { log: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
  );
  const stash = (secret: Record<string, string>) =>
    redisStore.set(
      revealStashKey(DEVICE_ID, REQUEST_ID),
      encryptStash(
        deriveStashKey(HUB_PRIV),
        Buffer.from(JSON.stringify(secret), 'utf8'),
        revealStashAad(DEVICE_ID, REQUEST_ID),
      ),
    );
  return {
    access,
    binding: new HostPluginSealedSecrets(access, {} as never),
    prisma,
    requested,
    zctrlQueue,
    audit,
    eventLog,
    stash,
  };
}

describe('delegated device-secret reveal', () => {
  let ctx: ReturnType<typeof build>;

  beforeEach(() => {
    ctx = build();
  });

  it('records REVEAL_REQUESTED as the delegated actor with the key id, then queues the zone controller', async () => {
    const result = await ctx.binding.requestDeviceSecretReveal({
      deviceId: DEVICE_ID,
      purpose: 'MGMT_ADMIN',
      version: 2,
      actor: ACTOR,
    });

    expect(result.status).toBe('pending');
    expect(ctx.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'REVEAL_REQUESTED',
        purpose: 'MGMT_ADMIN',
        version: 2,
        requestId: result.requestId,
        actor: expect.objectContaining({ type: 'USER', id: ACTOR.userId, onBehalfOf: null }),
        payload: { zoneId: 'zone-1', keyGen: 2, apiKeyId: ACTOR.apiKeyId },
      }),
      ctx.prisma,
    );
    expect(ctx.zctrlQueue.enqueueSagaJob).toHaveBeenCalledWith(
      'zone-1',
      'secret_reveal',
      result.requestId,
      { request_id: result.requestId, device_id: DEVICE_ID, secret: SEALED },
      DEVICE_ID,
    );
    expect(ctx.eventLog.record).toHaveBeenCalledOnce();
    expect(ctx.eventLog.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actionKey: 'device-secret.reveal-requested',
        outcome: 'SUCCEEDED',
        targetId: DEVICE_ID,
        metadata: expect.objectContaining({
          phase: 'requested',
          actorUserId: ACTOR.userId,
          revealRequestId: result.requestId,
        }),
      }),
    );
  });

  it('records the asserter and the staff address of a delegated reveal', async () => {
    const assertedBy = { userId: 'svc-1', apiKeyId: 'key-9', ip: '10.0.0.5', verified: true };

    await ctx.binding.requestDeviceSecretReveal({
      deviceId: DEVICE_ID,
      purpose: 'MGMT_ADMIN',
      version: 2,
      actor: { ...ACTOR, ip: '198.51.100.9', userAgent: 'Mozilla/5.0', assertedBy },
    });

    expect(ctx.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: expect.objectContaining({
          type: 'USER',
          id: ACTOR.userId,
          ip: '198.51.100.9',
          userAgent: 'Mozilla/5.0',
          onBehalfOf: assertedBy,
        }),
      }),
      ctx.prisma,
    );
    expect(ctx.eventLog.record).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ assertedByUserId: 'svc-1' }) }),
    );
  });

  it('stays pending until the zone controller stashes the reply', async () => {
    const status = await ctx.binding.getDeviceSecretRevealStatus({
      deviceId: DEVICE_ID,
      requestId: REQUEST_ID,
      actor: ACTOR,
    });

    expect(status).toEqual({ status: 'pending', secret: null });
  });

  it('hands the plaintext to the requester once and records REVEAL_DELIVERED against them', async () => {
    ctx.stash({ user: 'admin', pass: 'mgmt-pass' });
    const input = { deviceId: DEVICE_ID, requestId: REQUEST_ID, actor: ACTOR };

    expect(await ctx.binding.getDeviceSecretRevealStatus(input)).toEqual({
      status: 'ready',
      secret: { user: 'admin', pass: 'mgmt-pass' },
    });
    expect(await ctx.binding.getDeviceSecretRevealStatus(input)).toEqual({ status: 'unavailable', secret: null });
    expect(ctx.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'REVEAL_DELIVERED',
        actor: expect.objectContaining({ type: 'USER', id: ACTOR.userId }),
      }),
    );
    expect(ctx.eventLog.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actionKey: 'device-secret.revealed',
        metadata: expect.objectContaining({ actorUserId: ACTOR.userId, assertedByUserId: null }),
      }),
    );
  });

  it('records the end user and the asserter on the FAILED mirror row of a delegated reveal', async () => {
    const assertedBy = { userId: 'svc-1', apiKeyId: 'key-9', ip: '10.0.0.5', verified: true };
    ctx.prisma.deviceSecretAuditEvent.findFirst.mockResolvedValue({
      ...ctx.requested,
      createdAt: new Date(Date.now() - 600_000),
    });

    await ctx.binding.getDeviceSecretRevealStatus({
      deviceId: DEVICE_ID,
      requestId: REQUEST_ID,
      actor: { ...ACTOR, assertedBy },
    });

    expect(ctx.eventLog.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actionKey: 'device-secret.revealed',
        outcome: 'FAILED',
        metadata: expect.objectContaining({ actorUserId: ACTOR.userId, assertedByUserId: 'svc-1' }),
      }),
    );
  });

  it('hides a reveal from any other operator-org caller and leaves the stash for the requester', async () => {
    ctx.stash({ user: 'admin', pass: 'mgmt-pass' });

    await expect(
      ctx.binding.getDeviceSecretRevealStatus({
        deviceId: DEVICE_ID,
        requestId: REQUEST_ID,
        actor: { userId: 'someone-else', email: 'other@hydrahost.test' },
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(
      await ctx.binding.getDeviceSecretRevealStatus({ deviceId: DEVICE_ID, requestId: REQUEST_ID, actor: ACTOR }),
    ).toMatchObject({ status: 'ready' });
  });

  it('answers 404 for a request id it never issued', async () => {
    ctx.prisma.deviceSecretAuditEvent.findFirst.mockResolvedValue(null);

    await expect(
      ctx.binding.getDeviceSecretRevealStatus({ deviceId: DEVICE_ID, requestId: REQUEST_ID, actor: ACTOR }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('lists every stored purpose on the delegated seam while the hub session route keeps only BMC and CONSOLE', async () => {
    const delegated = await ctx.binding.listDeviceSecretVersions({ deviceId: DEVICE_ID });
    const session = await ctx.access.listVersions(DEVICE_ID);

    expect(delegated.map((version) => version.purpose)).toEqual(['BMC', 'MGMT_ADMIN', 'BMC_DEFAULT']);
    expect(delegated[0]?.createdBy).toBe(ACTOR.email);
    expect(session.map((version) => version.purpose)).toEqual(['BMC']);
  });

  it('rejects a malformed device id at the binding with 400', async () => {
    await expect(ctx.binding.listDeviceSecretVersions({ deviceId: 'not-a-uuid' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('rejects a reveal for a version past the int4 column before auditing or queueing it', async () => {
    await expect(
      ctx.binding.requestDeviceSecretReveal({
        deviceId: DEVICE_ID,
        purpose: 'MGMT_ADMIN',
        version: 2147483648,
        actor: ACTOR,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(ctx.audit.record).not.toHaveBeenCalled();
    expect(ctx.zctrlQueue.enqueueSagaJob).not.toHaveBeenCalled();
  });
});
