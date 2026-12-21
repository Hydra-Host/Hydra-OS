import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { DeviceSecretKind, DeviceSecretPurpose } from '@repo/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceSecretAccessService } from '../device-secret-access.service';
import { SecretStorageUnavailableError } from '../device-secret.service';
import { HostPluginSealedSecrets } from '../host-plugin-sealed-secrets';

const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const ACTOR = { userId: 'dcc-owner', email: 'dcc-owner@hydrahost.test', apiKeyId: 'dcc-key' };

function build() {
  const deviceSecretService = {
    write: vi.fn(async (_deviceId: string, purpose: DeviceSecretPurpose, kind: DeviceSecretKind) => ({
      version: 3,
      purpose,
      kind,
      createdAt: new Date('2026-11-03T00:00:00.000Z'),
      createdById: ACTOR.userId,
      invalidatedAt: null,
    })),
  };
  const prisma = { device: { findUnique: vi.fn().mockResolvedValue({ id: DEVICE_ID, deletedAt: null }) } };
  const atomPublisher = { publishCurrent: vi.fn().mockResolvedValue({ written: true }) };
  const eventLog = { record: vi.fn() };
  const contextService = { identity: undefined };
  const access = new DeviceSecretAccessService(
    deviceSecretService as never,
    contextService as never,
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    atomPublisher as never,
    eventLog as never,
    {} as never,
    { hubTabEnabled: () => true } as never,
    {} as never,
    { log: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
  );
  return {
    access,
    binding: new HostPluginSealedSecrets(access, {} as never),
    deviceSecretService,
    prisma,
    atomPublisher,
    eventLog,
  };
}

describe('delegated device-secret write', () => {
  let ctx: ReturnType<typeof build>;

  beforeEach(() => {
    ctx = build();
  });

  it('seals as the delegated actor, names the key in the audit, and echoes the actor email', async () => {
    const version = await ctx.binding.writeDeviceSecret({
      deviceId: DEVICE_ID,
      purpose: 'BMC_DEFAULT',
      kind: 'USER',
      secret: { user: 'ADMIN', pass: 'factory' },
      actor: ACTOR,
    });

    expect(ctx.deviceSecretService.write).toHaveBeenCalledWith(
      DEVICE_ID,
      DeviceSecretPurpose.BMC_DEFAULT,
      DeviceSecretKind.USER,
      { user: 'ADMIN', pass: 'factory' },
      ACTOR.userId,
      { apiKeyId: ACTOR.apiKeyId },
    );
    expect(version).toEqual({
      version: 3,
      purpose: 'BMC_DEFAULT',
      kind: 'USER',
      createdAt: '2026-11-03T00:00:00.000Z',
      createdBy: ACTOR.email,
      invalidatedAt: null,
    });
    expect(ctx.eventLog.record).not.toHaveBeenCalled();
  });

  it('refreshes the zone-controller atom for BMC but not for a purpose no zone controller reads', async () => {
    await ctx.binding.writeDeviceSecret({
      deviceId: DEVICE_ID,
      purpose: 'BMC',
      kind: 'USER',
      secret: { user: 'root', pass: 'calvin' },
      actor: ACTOR,
    });
    await ctx.binding.writeDeviceSecret({
      deviceId: DEVICE_ID,
      purpose: 'MGMT_ADMIN',
      kind: 'USER',
      secret: { user: 'admin', pass: 'mgmt-pass' },
      actor: ACTOR,
    });

    expect(ctx.atomPublisher.publishCurrent).toHaveBeenCalledTimes(1);
    expect(ctx.atomPublisher.publishCurrent).toHaveBeenCalledWith(
      DEVICE_ID,
      DeviceSecretPurpose.BMC,
      DeviceSecretKind.USER,
      { type: 'USER', id: ACTOR.userId },
    );
  });

  it('answers 404 for a soft-deleted device without sealing', async () => {
    ctx.prisma.device.findUnique.mockResolvedValue({ id: DEVICE_ID, deletedAt: new Date() });

    await expect(
      ctx.access.writeFor(ACTOR, DEVICE_ID, { purpose: 'MGMT_ADMIN', kind: 'USER', secret: { user: 'a', pass: 'b' } }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(ctx.deviceSecretService.write).not.toHaveBeenCalled();
  });

  it('maps an unenrolled zone to 409', async () => {
    ctx.deviceSecretService.write.mockRejectedValue(new SecretStorageUnavailableError('zone z-1 is not enrolled'));

    await expect(
      ctx.access.writeFor(ACTOR, DEVICE_ID, { purpose: 'MGMT_ADMIN', kind: 'USER', secret: { user: 'a', pass: 'b' } }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it.each([
    ['a token-atom purpose', { purpose: 'DEPLOYMENT_OS', kind: 'TOKEN', secret: { token: 't' } }],
    ['BMC/USER with an extra field', { purpose: 'BMC', kind: 'USER', secret: { user: 'r', pass: 'p', x: 'y' } }],
    ['SNMP with a non-SNMP kind', { purpose: 'SNMP', kind: 'USER', secret: { user: 'r', pass: 'p' } }],
    [
      'an SNMP_V3 auth pass under 8 characters',
      { purpose: 'SNMP', kind: 'SNMP_V3', secret: { user: 'u', authProtocol: 'SHA', authPass: 'short' } },
    ],
  ])('rejects %s with 400 before touching the store', async (_label, body) => {
    await expect(ctx.binding.writeDeviceSecret({ deviceId: DEVICE_ID, actor: ACTOR, ...body })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(ctx.deviceSecretService.write).not.toHaveBeenCalled();
  });
});
