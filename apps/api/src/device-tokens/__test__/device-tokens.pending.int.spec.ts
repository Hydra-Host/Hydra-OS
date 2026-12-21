// proves a DEPLOYMENT_OS token stays PENDING until its OS is deployed, the installed OS keeps a valid token until
// then, and promotion, superseding mints and teardown stay race-free under the row locks (live DB).
import { UnauthorizedException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import {
  createPrismaClientOptions,
  DeviceTokenAuditEventType,
  DeviceTokenContext,
  DeviceTokenRevocationReason,
  DeviceTokenStatus,
} from '@repo/database';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceTokensService } from '../device-tokens.service';

const connectionString = process.env.DATABASE_URL;
const RUN = randomUUID().slice(0, 8);

describe.skipIf(!connectionString)('DeviceTokensService PENDING lifecycle (integration, live DB)', () => {
  let prisma: PrismaClient;
  let service: DeviceTokensService;
  let deviceId: string;
  const deviceIds: string[] = [];

  const config = {
    get: vi.fn(() => undefined),
    getOrThrow: vi.fn(() => 'integration-pepper'),
  };
  const context = { deviceIdentity: undefined, identity: undefined, userId: null };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

  const phoneHome = (plaintext: string) =>
    service.verifyPlaintextToken({ plaintext, allowedContexts: [DeviceTokenContext.DEPLOYMENT_OS] });

  async function mintDeploymentOs(jobId?: string) {
    const issued = await service.issueDeploymentOsToken({ deviceId, jobId, issuedBy: 'system' });
    return { id: issued.tokenId, plaintext: issued.plaintext ?? '' };
  }

  async function installedOs() {
    const token = await mintDeploymentOs('plan-install');
    await phoneHome(token.plaintext);
    return token;
  }

  async function newDevice(label: string) {
    const device = await prisma.device.create({ data: { name: `device-token-${label}-${RUN}-${deviceIds.length}` } });
    deviceIds.push(device.id);
    deviceId = device.id;
  }

  const statusOf = async (id: string) =>
    (await prisma.deviceToken.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;

  const statuses = () =>
    prisma.deviceToken.findMany({
      where: { deviceId, context: DeviceTokenContext.DEPLOYMENT_OS },
      select: { id: true, status: true },
    });

  const auditEvents = (tokenId: string, event: DeviceTokenAuditEventType) =>
    prisma.deviceTokenAuditEvent.count({ where: { tokenId, event } });

  beforeAll(async () => {
    prisma = new PrismaClient(createPrismaClientOptions({ connectionString: connectionString ?? '' }));
    await prisma.$connect();
    ActiveRecordRegistry.configureForTest(prisma, null);
    service = new DeviceTokensService(
      prisma,
      config as never,
      context as never,
      { set: vi.fn().mockResolvedValue(null) } as never,
      { delKey: vi.fn(), writeAtomJson: vi.fn() } as never,
      { sealEphemeral: vi.fn() } as never,
      logger as never,
    );
  }, 60_000);

  beforeEach(async () => {
    await newDevice('pending');
  });

  afterAll(async () => {
    await prisma.device.deleteMany({ where: { id: { in: deviceIds } } });
    await prisma.$disconnect();
  }, 60_000);

  it('keeps the installed token verifying after a new mint for a reprovision that never deploys', async () => {
    const installed = await installedOs();

    await mintDeploymentOs('plan-failed');

    await expect(phoneHome(installed.plaintext)).resolves.toMatchObject({ tokenId: installed.id });
    expect(await auditEvents(installed.id, DeviceTokenAuditEventType.REVOKED)).toBe(0);
    expect(await auditEvents(installed.id, DeviceTokenAuditEventType.USED_AFTER_REVOKE)).toBe(0);
  });

  it('leaves the failed plan its PENDING token and the installed OS its ACTIVE one', async () => {
    const installed = await installedOs();
    const attempt = await mintDeploymentOs('plan-failed');

    expect(await statusOf(installed.id)).toBe(DeviceTokenStatus.ACTIVE);
    expect(await statusOf(attempt.id)).toBe(DeviceTokenStatus.PENDING);
  });

  it('after N failed reprovisions keeps exactly one ACTIVE (installed) and one PENDING (latest attempt)', async () => {
    const installed = await installedOs();
    let latest = { id: '', plaintext: '' };
    for (let i = 0; i < 5; i += 1) {
      latest = await mintDeploymentOs(`plan-failed-${i}`);
    }

    const rows = await statuses();
    expect(rows.filter((r) => r.status === DeviceTokenStatus.ACTIVE).map((r) => r.id)).toEqual([installed.id]);
    expect(rows.filter((r) => r.status === DeviceTokenStatus.PENDING).map((r) => r.id)).toEqual([latest.id]);
    await expect(phoneHome(installed.plaintext)).resolves.toBeDefined();
  });

  it("first use of plan P's token makes it the sole ACTIVE and revokes the prior one", async () => {
    const installed = await installedOs();
    const next = await mintDeploymentOs('plan-p');

    await expect(phoneHome(next.plaintext)).resolves.toMatchObject({ tokenId: next.id });

    expect(await statusOf(next.id)).toBe(DeviceTokenStatus.ACTIVE);
    const prior = await prisma.deviceToken.findUniqueOrThrow({ where: { id: installed.id } });
    expect(prior.status).toBe(DeviceTokenStatus.REVOKED);
    expect(prior.revokedReason).toBe(DeviceTokenRevocationReason.REPROVISION);
    expect(await auditEvents(installed.id, DeviceTokenAuditEventType.REVOKED)).toBe(1);
    const promoted = await prisma.deviceTokenAuditEvent.findMany({
      where: { tokenId: next.id, event: DeviceTokenAuditEventType.PROMOTED },
    });
    expect(promoted.map((e) => e.payload)).toEqual([{ jobId: null }]);
    await expect(phoneHome(installed.plaintext)).rejects.toThrow(UnauthorizedException);
  });

  it('rejects a superseded PENDING token and promotes the latest only once', async () => {
    const installed = await installedOs();
    const superseded = await mintDeploymentOs('plan-superseded');
    const latest = await mintDeploymentOs('plan-latest');

    await expect(phoneHome(superseded.plaintext)).rejects.toThrow(UnauthorizedException);
    expect(await statusOf(installed.id)).toBe(DeviceTokenStatus.ACTIVE);
    expect(await statusOf(latest.id)).toBe(DeviceTokenStatus.PENDING);

    await phoneHome(latest.plaintext);
    await phoneHome(latest.plaintext);
    expect(await auditEvents(installed.id, DeviceTokenAuditEventType.REVOKED)).toBe(1);
    expect(await auditEvents(latest.id, DeviceTokenAuditEventType.PROMOTED)).toBe(1);
  });

  it('promotes a plan-less (render-on-miss) PENDING token on its first successful verify', async () => {
    const installed = await installedOs();
    const rendered = await mintDeploymentOs();

    await expect(phoneHome(rendered.plaintext)).resolves.toMatchObject({ tokenId: rendered.id });

    expect(await statusOf(rendered.id)).toBe(DeviceTokenStatus.ACTIVE);
    await expect(phoneHome(installed.plaintext)).rejects.toThrow(UnauthorizedException);
  });

  it('records the device as the actor of a first-use promotion', async () => {
    const installed = await installedOs();
    const next = await mintDeploymentOs('plan-lost-result');

    await expect(phoneHome(next.plaintext)).resolves.toMatchObject({ tokenId: next.id });

    expect(await statusOf(next.id)).toBe(DeviceTokenStatus.ACTIVE);
    const promoted = await prisma.deviceTokenAuditEvent.findMany({
      where: { tokenId: next.id, event: DeviceTokenAuditEventType.PROMOTED },
    });
    expect(promoted.map((e) => [e.actor, e.payload])).toEqual([[`device:${deviceId}`, { jobId: null }]]);
    await expect(phoneHome(installed.plaintext)).rejects.toThrow(UnauthorizedException);
  });

  it('serializes concurrent first uses of a PENDING token: one ACTIVE, one REVOKED audit, no error', async () => {
    for (let round = 0; round < 5; round += 1) {
      await newDevice('race');
      const installed = await installedOs();
      const next = await mintDeploymentOs('plan-race');

      await Promise.all([phoneHome(next.plaintext), phoneHome(next.plaintext)]);

      const rows = await statuses();
      expect(rows.filter((r) => r.status === DeviceTokenStatus.ACTIVE).map((r) => r.id)).toEqual([next.id]);
      expect(await auditEvents(installed.id, DeviceTokenAuditEventType.REVOKED)).toBe(1);
      expect(await auditEvents(next.id, DeviceTokenAuditEventType.PROMOTED)).toBe(1);
    }
  });

  it('keeps exactly one ACTIVE token when a mint races the promotion of the PENDING it supersedes', async () => {
    for (let round = 0; round < 5; round += 1) {
      await newDevice('mint-race');
      await installedOs();
      const first = await mintDeploymentOs('plan-a');

      await Promise.allSettled([phoneHome(first.plaintext), mintDeploymentOs('plan-b')]);

      const rows = await statuses();
      expect(rows.filter((r) => r.status === DeviceTokenStatus.ACTIVE)).toHaveLength(1);
      expect(rows.filter((r) => r.status === DeviceTokenStatus.PENDING)).toHaveLength(1);
    }
  });

  it('enqueue-failure compensation revokes only the new PENDING token', async () => {
    const installed = await installedOs();
    const attempt = await mintDeploymentOs('plan-enqueue-failed');

    await service.revokeToken({
      tokenId: attempt.id,
      reason: DeviceTokenRevocationReason.REPROVISION,
      actor: 'system',
    });

    expect(await statusOf(attempt.id)).toBe(DeviceTokenStatus.REVOKED);
    expect(await auditEvents(attempt.id, DeviceTokenAuditEventType.REVOKED)).toBe(1);
    await expect(phoneHome(installed.plaintext)).resolves.toBeDefined();
  });

  it('deprovision revokes both ACTIVE and PENDING tokens, and the PENDING one cannot promote itself after', async () => {
    const installed = await installedOs();
    const attempt = await mintDeploymentOs('plan-pending');

    await service.revokeDeploymentTokensForDevice(deviceId, DeviceTokenRevocationReason.DEPLOYMENT_ENDED);

    for (const token of [installed, attempt]) {
      expect(await statusOf(token.id)).toBe(DeviceTokenStatus.REVOKED);
      expect(await auditEvents(token.id, DeviceTokenAuditEventType.REVOKED)).toBe(1);
    }
    await expect(phoneHome(attempt.plaintext)).rejects.toThrow(UnauthorizedException);
  });

  it('end-of-deployment (runWithDeploymentTokenRevocation) revokes both ACTIVE and PENDING tokens', async () => {
    const installed = await installedOs();
    const attempt = await mintDeploymentOs('plan-pending');

    await service.runWithDeploymentTokenRevocation(
      { deviceId, reason: DeviceTokenRevocationReason.DEPLOYMENT_ENDED },
      async () => undefined,
    );

    for (const token of [installed, attempt]) {
      expect(await statusOf(token.id)).toBe(DeviceTokenStatus.REVOKED);
      expect(await auditEvents(token.id, DeviceTokenAuditEventType.REVOKED)).toBe(1);
    }
  });

  it('flags the installed token as superseded only while a newer PENDING exists', async () => {
    const installed = await installedOs();
    await expect(service.hasOtherPendingDeploymentOsToken(deviceId, installed.id)).resolves.toBe(false);

    const next = await mintDeploymentOs('plan-next');
    await expect(service.hasOtherPendingDeploymentOsToken(deviceId, installed.id)).resolves.toBe(true);

    await phoneHome(next.plaintext);
    await expect(service.hasOtherPendingDeploymentOsToken(deviceId, next.id)).resolves.toBe(false);
  });

  it('still revokes the prior ACTIVE BROKKR_LIVE token at mint', async () => {
    const first = await service.issueHydraOsLiveToken({ deviceId });
    const second = await service.issueHydraOsLiveToken({ deviceId });

    expect(await statusOf(first.tokenId)).toBe(DeviceTokenStatus.REVOKED);
    expect(await statusOf(second.tokenId)).toBe(DeviceTokenStatus.ACTIVE);
  });
});
