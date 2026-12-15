import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { ActiveRecordRegistry } from '@repo/active-record';
import {
  DeviceSecretActorType,
  DeviceSecretKind,
  DeviceSecretPurpose,
  DeviceTokenAuditEventType,
  DeviceTokenContext,
  DeviceTokenRevocationReason,
  DeviceTokenStatus,
} from '@repo/database';
import { ContextService } from 'src/common/context/context.service';
import { ConfigAtomWriter, REDIS_CLIENT } from 'src/common/redis';
import { REDIS_KEYS } from 'src/common/redis/redis-keys';
import { DeviceSecretAtomSchema } from 'src/device-secret/device-secret-atom.schema';
import { DeviceSecretService, SecretStorageUnavailableError } from 'src/device-secret/device-secret.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { displayIdFromHash, hashDeviceToken } from '../device-token.crypto';
import { DeviceTokensService } from '../device-tokens.service';

const { counterAdd } = vi.hoisted(() => ({ counterAdd: vi.fn() }));
vi.mock('@repo/telemetry', () => ({
  getTelemetryMeter: () => ({
    createCounter: (name: string) => ({
      add: (value: number, attributes?: Record<string, unknown>) => counterAdd(name, value, attributes),
    }),
  }),
}));

const PEPPER = 'test-pepper';
const PLAINTEXT = 'test-os-token-example';
const TOKEN_HASH = hashDeviceToken(PLAINTEXT, PEPPER);

const activeToken = {
  id: 'token-id',
  deviceId: 'device-id',
  deploymentId: 'deployment-id',
  context: DeviceTokenContext.DEPLOYMENT_OS,
  status: DeviceTokenStatus.ACTIVE,
  expiresAt: new Date(Date.now() + 60_000),
  device: {
    id: 'device-id',
    supplierId: 'supplier-id',
    zoneId: 'zone-id',
    systemUuid: 'system-uuid',
  },
};

function tokenRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'existing-token',
    deviceId: 'device-id',
    deploymentId: null,
    context: DeviceTokenContext.DEPLOYMENT_OS,
    tokenHash: 'existing-hash',
    displayId: 'existing-display',
    status: DeviceTokenStatus.ACTIVE,
    rotationGeneration: 0,
    expiresAt: null,
    lastUsedAt: null,
    lastUsedIp: null,
    revokedAt: null,
    revokedReason: null,
    revokedNote: null,
    issuedBy: 'system',
    jobId: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

describe('DeviceTokensService', () => {
  let service: DeviceTokensService;
  let findUnique: Mock;
  let findFirst: Mock;
  let deviceFindUnique: Mock;
  let auditCreate: Mock;
  let redisSet: Mock;
  let writeAtomJson: Mock;
  let delKey: Mock;
  let transaction: Mock;
  let txTokenFindFirst: Mock;
  let txTokenCreate: Mock;
  let txTokenUpdate: Mock;
  let txTokenFindUnique: Mock;
  let txTokenUpdateMany: Mock;
  let txRevoke: Mock;
  let txQueryRaw: Mock;
  let txAuditCreate: Mock;
  let configGet: Mock;
  let sealEphemeral: Mock;
  let loggerWarn: Mock;

  beforeEach(async () => {
    counterAdd.mockReset();
    loggerWarn = vi.fn();
    findUnique = vi.fn();
    findFirst = vi.fn();
    deviceFindUnique = vi.fn();
    auditCreate = vi.fn().mockResolvedValue({});
    redisSet = vi.fn().mockResolvedValue(null);
    writeAtomJson = vi.fn().mockResolvedValue(undefined);
    delKey = vi.fn().mockResolvedValue(undefined);
    sealEphemeral = vi.fn();

    const rowsById = new Map<string, Record<string, unknown>>();
    const remember = (rows: Record<string, unknown>[]): Record<string, unknown>[] => {
      for (const row of rows) rowsById.set(row.id as string, row);
      return rows;
    };

    txTokenFindFirst = vi.fn(async () => null);
    txTokenCreate = vi.fn((args: { data: Record<string, unknown> }) => ({
      ...tokenRow(),
      ...args.data,
      id: 'new-token',
      createdAt: new Date('2026-02-01T00:00:00Z'),
      updatedAt: new Date('2026-02-01T00:00:00Z'),
    }));
    txTokenUpdate = vi.fn((args: { where: { id: string }; data: Record<string, unknown> }) => ({
      ...(rowsById.get(args.where.id) ?? tokenRow({ id: args.where.id })),
      ...args.data,
      updatedAt: new Date('2026-03-01T00:00:00Z'),
    }));
    txAuditCreate = vi.fn().mockResolvedValue({});
    txTokenFindUnique = vi.fn(async () => null);
    txTokenUpdateMany = vi.fn(async () => ({ count: 1 }));
    txRevoke = vi.fn(async () => []);
    txQueryRaw = vi.fn(async () => []);

    const tx = {
      $queryRaw: txQueryRaw,
      deviceToken: {
        findUnique: txTokenFindUnique,
        updateMany: txTokenUpdateMany,
        updateManyAndReturn: txRevoke,
        findFirst: async (args?: object) => {
          const row = (await txTokenFindFirst(args)) as Record<string, unknown> | null;
          return row ? remember([row])[0] : null;
        },
        create: txTokenCreate,
        update: txTokenUpdate,
      },
      deviceTokenAuditEvent: { create: txAuditCreate },
    };
    transaction = vi.fn(<T>(cb: (txClient: typeof tx) => Promise<T>) => cb(tx));

    ActiveRecordRegistry.configureForTest({ deviceToken: tx.deviceToken }, null);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DeviceTokensService,
        {
          provide: PrismaClient,
          useValue: {
            device: { findUnique: deviceFindUnique },
            deviceToken: { findUnique, findFirst },
            deviceTokenAuditEvent: { create: auditCreate },
            $transaction: transaction,
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: (configGet = vi.fn((key: string) => (key === 'DEVICE_TOKEN_PEPPER' ? PEPPER : undefined))),
            getOrThrow: vi.fn((key: string) => {
              if (key === 'DEVICE_TOKEN_PEPPER') return PEPPER;
              throw new Error(`unexpected config key: ${key}`);
            }),
          },
        },
        {
          provide: ContextService,
          useValue: { deviceIdentity: undefined, identity: undefined, userId: null },
        },
        { provide: REDIS_CLIENT, useValue: { set: redisSet, del: vi.fn() } },
        { provide: ConfigAtomWriter, useValue: { delKey, writeAtomJson } },
        {
          provide: 'LoggerServiceDeviceTokensService',
          useValue: { log: vi.fn(), warn: loggerWarn, error: vi.fn(), debug: vi.fn() },
        },
        { provide: DeviceSecretService, useValue: { sealEphemeral } },
      ],
    }).compile();

    service = module.get(DeviceTokensService);
  });

  it('fails closed when DEVICE_TOKEN_PEPPER is unset (no fallback)', () => {
    const config = {
      getOrThrow: vi.fn((key: string) => {
        throw new Error(`missing config: ${key}`);
      }),
    } as unknown as ConfigService;
    expect(
      () =>
        new DeviceTokensService({} as never, config, {} as never, {} as never, {} as never, {} as never, {} as never),
    ).toThrow('missing config: DEVICE_TOKEN_PEPPER');
  });

  it('fails closed when DEVICE_TOKEN_PEPPER is blank', () => {
    const config = { getOrThrow: vi.fn(() => '   ') } as unknown as ConfigService;
    expect(
      () =>
        new DeviceTokensService({} as never, config, {} as never, {} as never, {} as never, {} as never, {} as never),
    ).toThrow('DEVICE_TOKEN_PEPPER must be a non-empty secret');
  });

  it('rejects unknown token hashes', async () => {
    findUnique.mockResolvedValue(null);

    await expect(
      service.verifyPlaintextToken({ plaintext: PLAINTEXT, allowedContexts: [DeviceTokenContext.DEPLOYMENT_OS] }),
    ).rejects.toThrow(UnauthorizedException);
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { tokenHash: TOKEN_HASH } }));
  });

  describe('unknown token signal', () => {
    const route = 'GET /api/v1/bmc/phone-home';

    it('warns once with the peppered display id, ip and route, counts it, and writes no audit row', async () => {
      findUnique.mockResolvedValue(null);

      await expect(
        service.verifyPlaintextToken({
          plaintext: 'not-a-real-token',
          allowedContexts: [DeviceTokenContext.DEPLOYMENT_OS],
          ip: '198.51.100.9',
          route,
        }),
      ).rejects.toThrow(new UnauthorizedException('Unknown device token'));

      const fullHash = hashDeviceToken('not-a-real-token', PEPPER);
      expect(loggerWarn).toHaveBeenCalledTimes(1);
      expect(loggerWarn).toHaveBeenCalledWith(
        `device_token.unknown token=${displayIdFromHash(fullHash)} ip=198.51.100.9 route=${route}`,
      );
      for (const line of loggerWarn.mock.calls.flat().map(String)) {
        expect(line).not.toContain('not-a-real-token');
        expect(line).not.toContain(fullHash);
      }
      expect(auditCreate).not.toHaveBeenCalled();
      expect(txAuditCreate).not.toHaveBeenCalled();
      expect(counterAdd).toHaveBeenCalledTimes(1);
      expect(counterAdd).toHaveBeenCalledWith('brokkr.device_token.unknown', 1, { route });
    });

    it('logs placeholders without ip and route', async () => {
      findUnique.mockResolvedValue(null);

      await expect(
        service.verifyPlaintextToken({ plaintext: PLAINTEXT, allowedContexts: [DeviceTokenContext.DEPLOYMENT_OS] }),
      ).rejects.toThrow(UnauthorizedException);

      expect(loggerWarn).toHaveBeenCalledWith(
        `device_token.unknown token=${displayIdFromHash(TOKEN_HASH)} ip=- route=-`,
      );
      expect(counterAdd).toHaveBeenCalledWith('brokkr.device_token.unknown', 1, { route: 'unknown' });
    });

    it('does not fire for a valid token', async () => {
      findUnique.mockResolvedValue(activeToken);

      await service.verifyPlaintextToken({
        plaintext: PLAINTEXT,
        allowedContexts: [DeviceTokenContext.DEPLOYMENT_OS],
        route,
      });

      expect(counterAdd).not.toHaveBeenCalledWith('brokkr.device_token.unknown', expect.anything(), expect.anything());
      expect(loggerWarn).not.toHaveBeenCalledWith(expect.stringContaining('device_token.unknown'));
    });

    it('does not fire for an expired token, which is audited instead', async () => {
      findUnique.mockResolvedValue({ ...activeToken, expiresAt: new Date(Date.now() - 60_000) });

      await expect(
        service.verifyPlaintextToken({
          plaintext: PLAINTEXT,
          allowedContexts: [DeviceTokenContext.DEPLOYMENT_OS],
          route,
        }),
      ).rejects.toThrow(UnauthorizedException);

      expect(auditCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ event: DeviceTokenAuditEventType.USED_AFTER_EXPIRY }),
      });
      expect(loggerWarn).not.toHaveBeenCalledWith(expect.stringContaining('device_token.unknown'));
      expect(counterAdd).not.toHaveBeenCalled();
    });
  });

  it('rejects context mismatches after database lookup', async () => {
    findUnique.mockResolvedValue(activeToken);
    await expect(
      service.verifyPlaintextToken({ plaintext: PLAINTEXT, allowedContexts: [DeviceTokenContext.BROKKR_LIVE] }),
    ).rejects.toThrow(UnauthorizedException);
    expect(findUnique).toHaveBeenCalled();
  });

  it('audits used-after-revoke attempts', async () => {
    findUnique.mockResolvedValue({ ...activeToken, status: DeviceTokenStatus.REVOKED });

    await expect(
      service.verifyPlaintextToken({
        plaintext: PLAINTEXT,
        allowedContexts: [DeviceTokenContext.DEPLOYMENT_OS],
        ip: '127.0.0.1',
        userAgent: 'vitest',
      }),
    ).rejects.toThrow(UnauthorizedException);

    expect(auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tokenId: 'token-id',
        event: DeviceTokenAuditEventType.USED_AFTER_REVOKE,
        ip: '127.0.0.1',
        userAgent: 'vitest',
      }),
    });
  });

  // The phone-home guard sets skipFailureAudit once a client IP is over its failed-auth budget, so a NAT'd zone full
  // of stale tokens (or a box replaying one) can't turn every retry into an audit row.
  it.each([
    ['a revoked', { status: DeviceTokenStatus.REVOKED }],
    ['an expired', { expiresAt: new Date(Date.now() - 60_000) }],
  ])('still rejects %s token but writes no audit row when skipFailureAudit is set', async (_label, overrides) => {
    findUnique.mockResolvedValue({ ...activeToken, ...overrides });

    await expect(
      service.verifyPlaintextToken({
        plaintext: PLAINTEXT,
        allowedContexts: [DeviceTokenContext.DEPLOYMENT_OS],
        skipFailureAudit: true,
      }),
    ).rejects.toThrow(UnauthorizedException);

    expect(auditCreate).not.toHaveBeenCalled();
  });

  describe('first use of a PENDING token', () => {
    const pendingToken = { ...activeToken, status: DeviceTokenStatus.PENDING };

    beforeEach(() => {
      txTokenFindUnique.mockResolvedValue({
        deviceId: 'device-id',
        context: DeviceTokenContext.DEPLOYMENT_OS,
        displayId: 'dtok_new',
      });
    });

    it('promotes it and revokes the prior ACTIVE token before authenticating', async () => {
      findUnique.mockResolvedValue(pendingToken);
      txQueryRaw.mockResolvedValue([
        { id: 'old-token', status: DeviceTokenStatus.ACTIVE, jobId: null },
        { id: 'token-id', status: DeviceTokenStatus.PENDING, jobId: null },
      ]);
      txRevoke.mockResolvedValue([tokenRow({ id: 'old-token' })]);

      await expect(
        service.verifyPlaintextToken({ plaintext: PLAINTEXT, allowedContexts: [DeviceTokenContext.DEPLOYMENT_OS] }),
      ).resolves.toMatchObject({ tokenId: 'token-id' });

      expect(txRevoke).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            deviceId: 'device-id',
            context: DeviceTokenContext.DEPLOYMENT_OS,
            status: DeviceTokenStatus.ACTIVE,
            id: { not: 'token-id' },
          },
          data: expect.objectContaining({ revokedReason: DeviceTokenRevocationReason.REPROVISION }),
        }),
      );
      expect(txTokenUpdateMany).toHaveBeenCalledWith({
        where: { id: 'token-id', status: DeviceTokenStatus.PENDING },
        data: { status: DeviceTokenStatus.ACTIVE },
      });
      expect(txRevoke.mock.invocationCallOrder[0]).toBeLessThan(txTokenUpdateMany.mock.invocationCallOrder[0]);
      expect(txAuditCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ tokenId: 'token-id', event: DeviceTokenAuditEventType.PROMOTED }),
      });
    });

    it('authenticates without writes when a concurrent promoter already made it ACTIVE', async () => {
      findUnique.mockResolvedValue(pendingToken);
      txQueryRaw.mockResolvedValue([{ id: 'token-id', status: DeviceTokenStatus.ACTIVE, jobId: null }]);

      await expect(
        service.verifyPlaintextToken({ plaintext: PLAINTEXT, allowedContexts: [DeviceTokenContext.DEPLOYMENT_OS] }),
      ).resolves.toMatchObject({ tokenId: 'token-id' });

      expect(txRevoke).not.toHaveBeenCalled();
      expect(txTokenUpdateMany).not.toHaveBeenCalled();
    });

    it('rejects with 401 when it was revoked before the promotion took its lock', async () => {
      findUnique.mockResolvedValue(pendingToken);
      txQueryRaw.mockResolvedValue([{ id: 'token-id', status: DeviceTokenStatus.REVOKED, jobId: null }]);

      await expect(
        service.verifyPlaintextToken({ plaintext: PLAINTEXT, allowedContexts: [DeviceTokenContext.DEPLOYMENT_OS] }),
      ).rejects.toThrow(UnauthorizedException);

      expect(txTokenUpdateMany).not.toHaveBeenCalled();
      expect(redisSet).not.toHaveBeenCalled();
      expect(auditCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ tokenId: 'token-id', event: DeviceTokenAuditEventType.USED_AFTER_REVOKE }),
      });
    });
  });

  describe('promoteDeploymentOsTokenForJob', () => {
    it("promotes only the plan's PENDING token", async () => {
      findFirst.mockResolvedValue({ id: 'token-id' });
      txTokenFindUnique.mockResolvedValue({
        deviceId: 'device-id',
        context: DeviceTokenContext.DEPLOYMENT_OS,
        displayId: 'dtok_new',
      });
      txQueryRaw.mockResolvedValue([{ id: 'token-id', status: DeviceTokenStatus.PENDING, jobId: 'plan-1' }]);

      await expect(service.promoteDeploymentOsTokenForJob('device-id', 'plan-1')).resolves.toBe(true);

      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            deviceId: 'device-id',
            context: DeviceTokenContext.DEPLOYMENT_OS,
            status: DeviceTokenStatus.PENDING,
            jobId: 'plan-1',
          },
        }),
      );
      expect(txAuditCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tokenId: 'token-id',
          event: DeviceTokenAuditEventType.PROMOTED,
          payload: { jobId: 'plan-1' },
        }),
      });
    });

    it('is a no-op for a plan with no PENDING token (duplicate or stale result)', async () => {
      findFirst.mockResolvedValue(null);

      await expect(service.promoteDeploymentOsTokenForJob('device-id', 'plan-stale')).resolves.toBe(false);

      expect(transaction).not.toHaveBeenCalled();
    });
  });

  it('audits used-after-expiry attempts', async () => {
    findUnique.mockResolvedValue({ ...activeToken, expiresAt: new Date(Date.now() - 60_000) });

    await expect(
      service.verifyPlaintextToken({ plaintext: PLAINTEXT, allowedContexts: [DeviceTokenContext.DEPLOYMENT_OS] }),
    ).rejects.toThrow(UnauthorizedException);

    expect(auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tokenId: 'token-id',
        event: DeviceTokenAuditEventType.USED_AFTER_EXPIRY,
      }),
    });
  });

  it('returns device identity and throttles last-used updates', async () => {
    findUnique.mockResolvedValue(activeToken);

    await expect(
      service.verifyPlaintextToken({
        plaintext: PLAINTEXT,
        allowedContexts: [DeviceTokenContext.DEPLOYMENT_OS],
        ip: '127.0.0.1',
      }),
    ).resolves.toMatchObject({
      deviceId: 'device-id',
      tokenId: 'token-id',
      context: DeviceTokenContext.DEPLOYMENT_OS,
      deploymentId: 'deployment-id',
      supplierId: 'supplier-id',
      zoneId: 'zone-id',
      systemUuid: 'system-uuid',
    });
    expect(redisSet).toHaveBeenCalledWith(REDIS_KEYS.deviceTokenLastUsed('token-id'), '1', 'EX', 60, 'NX');
  });

  describe('publishHydraOsLiveTokenMaterial', () => {
    const ZONE_ID = '00000000-0000-0000-0000-000000000001';
    const DEVICE_ID = '00000000-0000-0000-0000-0000000000aa';
    const material = {
      brokkr_live_token: 'test-live-token-example',
      endpoint: 'https://hub.example/api/v1/bmc/phone-home',
      exp: 1_900_000_000,
    };
    // Shaped like DeviceSecretService.sealEphemeral's envelope; the opaque fields stand in for real ciphertext.
    const envelope = {
      zoneId: ZONE_ID,
      zoneKeyId: '00000000-0000-0000-0000-0000000000e1',
      deviceId: DEVICE_ID,
      purpose: DeviceSecretPurpose.BROKKR_LIVE,
      kind: DeviceSecretKind.TOKEN,
      keyGen: 1,
      ephPub: 'ZXBo',
      ciphertext: 'Y2lwaGVy',
      tag: 'dGFn',
    };

    beforeEach(() => {
      deviceFindUnique.mockResolvedValue({ zoneId: ZONE_ID });
    });

    it('seals the material as a BROKKR_LIVE TOKEN and writes the envelope to the server_token atom', async () => {
      sealEphemeral.mockResolvedValue(envelope);

      await service.publishHydraOsLiveTokenMaterial({ deviceId: DEVICE_ID, material, requestId: 'rotate:token-id' });

      expect(sealEphemeral).toHaveBeenCalledWith(
        ZONE_ID,
        DEVICE_ID,
        DeviceSecretPurpose.BROKKR_LIVE,
        DeviceSecretKind.TOKEN,
        { ...material, exp: String(material.exp) },
        { type: DeviceSecretActorType.SYSTEM, id: null },
      );
      expect(writeAtomJson).toHaveBeenCalledWith(
        ZONE_ID,
        `device:${DEVICE_ID}:server_token`,
        envelope,
        DeviceSecretAtomSchema,
        86_400,
        { request_id: 'rotate:token-id' },
      );
      expect(JSON.stringify(writeAtomJson.mock.calls)).not.toContain(material.brokkr_live_token);
    });

    it('propagates a seal failure and writes nothing', async () => {
      sealEphemeral.mockRejectedValue(new SecretStorageUnavailableError('zone not enrolled'));

      await expect(
        service.publishHydraOsLiveTokenMaterial({ deviceId: DEVICE_ID, material, requestId: 'rotate:token-id' }),
      ).rejects.toBeInstanceOf(SecretStorageUnavailableError);
      expect(writeAtomJson).not.toHaveBeenCalled();
    });
  });

  describe('phone-home endpoint base URL', () => {
    it('prefers PHONE_HOME_BASE_URL over BASE_URL (device must reach the gateway, not the auth plane)', async () => {
      configGet.mockImplementation((key: string) => {
        if (key === 'DEVICE_TOKEN_PEPPER') return PEPPER;
        if (key === 'PHONE_HOME_BASE_URL') return 'http://192.168.200.1:8001';
        if (key === 'BASE_URL') return 'http://localhost:3000';
        return undefined;
      });
      const issued = await service.issueDeploymentOsToken({ deviceId: 'device-id' });

      expect(issued.material.endpoint).toBe('http://192.168.200.1:8001/api/v1/bmc/phone-home');
    });

    it('falls back to BASE_URL when PHONE_HOME_BASE_URL is unset', async () => {
      configGet.mockImplementation((key: string) => {
        if (key === 'DEVICE_TOKEN_PEPPER') return PEPPER;
        if (key === 'BASE_URL') return 'https://hub.example';
        return undefined;
      });
      const issued = await service.issueDeploymentOsToken({ deviceId: 'device-id' });

      expect(issued.material.endpoint).toBe('https://hub.example/api/v1/bmc/phone-home');
    });
  });

  describe('issueToken (DEPLOYMENT_OS)', () => {
    it('mints a PENDING plan-bound token and revokes only the prior PENDING, never the ACTIVE one', async () => {
      txRevoke.mockResolvedValue([tokenRow({ id: 'old-pending-token', status: DeviceTokenStatus.PENDING })]);

      const issued = await service.issueDeploymentOsToken({
        deviceId: 'device-id',
        jobId: 'plan-2',
        issuedBy: 'admin',
      });

      expect(txRevoke).toHaveBeenCalledOnce();
      expect(txRevoke).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            deviceId: 'device-id',
            context: DeviceTokenContext.DEPLOYMENT_OS,
            status: { in: [DeviceTokenStatus.PENDING] },
          },
          data: expect.objectContaining({ status: DeviceTokenStatus.REVOKED }),
        }),
      );
      expect(txRevoke.mock.invocationCallOrder[0]).toBeLessThan(txTokenCreate.mock.invocationCallOrder[0]);
      expect(txTokenCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: DeviceTokenStatus.PENDING, jobId: 'plan-2' }),
        }),
      );
      expect(txAuditCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ tokenId: 'old-pending-token', event: DeviceTokenAuditEventType.REVOKED }),
      });
      expect(txAuditCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tokenId: 'new-token',
          event: DeviceTokenAuditEventType.ISSUED,
          actor: 'admin',
        }),
      });
      expect(issued.material).toEqual({
        deployment_os_token: issued.plaintext,
        endpoint: expect.stringContaining('/bmc/phone-home'),
      });
      expect(issued.reused).toBe(false);
    });

    it('does not clear any Redis atom when only DEPLOYMENT_OS tokens are revoked', async () => {
      txRevoke.mockResolvedValue([tokenRow({ id: 'old-deployment-token', status: DeviceTokenStatus.PENDING })]);
      await service.issueDeploymentOsToken({ deviceId: 'device-id' });
      expect(delKey).not.toHaveBeenCalled();
    });
  });

  describe('issueToken (BROKKR_LIVE)', () => {
    it('writes an ISSUED audit row and returns Hydra OS Live material with an exp', async () => {
      const issued = await service.issueHydraOsLiveToken({ deviceId: 'device-id', issuedBy: 'system' });

      expect(txAuditCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ tokenId: 'new-token', event: DeviceTokenAuditEventType.ISSUED }),
      });
      expect(issued.material).toEqual({
        brokkr_live_token: issued.plaintext,
        endpoint: expect.stringContaining('/bmc/phone-home'),
        exp: expect.any(Number),
      });
    });

    it('revokes the ACTIVE BROKKR_LIVE token on rotation and clears the published Redis atom', async () => {
      txRevoke.mockResolvedValue([tokenRow({ id: 'old-live-token', context: DeviceTokenContext.BROKKR_LIVE })]);
      deviceFindUnique.mockResolvedValue({ zoneId: 'zone-id' });

      await service.issueHydraOsLiveToken({ deviceId: 'device-id' });

      expect(txRevoke).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            deviceId: 'device-id',
            context: DeviceTokenContext.BROKKR_LIVE,
            status: { in: [DeviceTokenStatus.ACTIVE] },
          },
          data: expect.objectContaining({ status: DeviceTokenStatus.REVOKED }),
        }),
      );
      expect(txTokenCreate).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: DeviceTokenStatus.ACTIVE }) }),
      );
      expect(delKey).toHaveBeenCalledWith('zone-id', 'device:device-id:server_token');
    });
  });

  describe('revokeWhereTx (via revokeToken)', () => {
    it('writes a ROTATED audit row when the revocation reason is ROTATION', async () => {
      txRevoke.mockResolvedValue([tokenRow({ id: 'tok-rotate', context: DeviceTokenContext.BROKKR_LIVE })]);
      deviceFindUnique.mockResolvedValue({ zoneId: 'zone-id' });

      await service.revokeToken({ tokenId: 'tok-rotate', reason: DeviceTokenRevocationReason.ROTATION });

      expect(txAuditCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ tokenId: 'tok-rotate', event: DeviceTokenAuditEventType.ROTATED }),
      });
    });

    it('writes a REVOKED audit row for non-rotation reasons', async () => {
      txRevoke.mockResolvedValue([tokenRow({ id: 'tok-manual' })]);

      await service.revokeToken({ tokenId: 'tok-manual', reason: DeviceTokenRevocationReason.MANUAL });

      expect(txAuditCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ tokenId: 'tok-manual', event: DeviceTokenAuditEventType.REVOKED }),
      });
    });

    it('is a no-op (no audit row, no atom clear) when the token is already revoked', async () => {
      txRevoke.mockResolvedValue([]);

      await service.revokeToken({ tokenId: 'tok-already', reason: DeviceTokenRevocationReason.MANUAL });

      expect(txAuditCreate).not.toHaveBeenCalled();
      expect(delKey).not.toHaveBeenCalled();
    });

    it('revokes a PENDING token as live, conditional on its prior status', async () => {
      txRevoke.mockResolvedValue([tokenRow({ id: 'tok-pending', status: DeviceTokenStatus.PENDING })]);

      await service.revokeToken({ tokenId: 'tok-pending', reason: DeviceTokenRevocationReason.REPROVISION });

      expect(txRevoke).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'tok-pending', status: { in: [DeviceTokenStatus.ACTIVE, DeviceTokenStatus.PENDING] } },
        }),
      );
      expect(txAuditCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ tokenId: 'tok-pending', event: DeviceTokenAuditEventType.REVOKED }),
      });
    });
  });

  describe('runWithDeploymentTokenRevocation', () => {
    it('runs the action before revoking deployment tokens and returns the action result', async () => {
      const order: string[] = [];
      const action = vi.fn(async () => {
        order.push('action');
        return 'action-result';
      });
      txRevoke.mockImplementation(async () => {
        order.push('revoke');
        return [tokenRow({ id: 'dep-token' })];
      });

      const result = await service.runWithDeploymentTokenRevocation(
        { deviceId: 'device-id', reason: DeviceTokenRevocationReason.DEPLOYMENT_ENDED },
        action,
      );

      expect(result).toBe('action-result');
      expect(order).toEqual(['action', 'revoke']);
    });

    it('revokes ACTIVE and PENDING deployment tokens after locking them', async () => {
      await service.runWithDeploymentTokenRevocation(
        { deviceId: 'device-id', reason: DeviceTokenRevocationReason.DEPLOYMENT_ENDED },
        async () => undefined,
      );

      expect(txQueryRaw).toHaveBeenCalledOnce();
      expect(txQueryRaw.mock.invocationCallOrder[0]).toBeLessThan(txRevoke.mock.invocationCallOrder[0]);
      expect(txRevoke).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            deviceId: 'device-id',
            context: DeviceTokenContext.DEPLOYMENT_OS,
            status: { in: [DeviceTokenStatus.ACTIVE, DeviceTokenStatus.PENDING] },
          },
        }),
      );
    });
  });

  describe('clearPublishedAuthMaterialForRevokedTokens (BROKKR_LIVE-only filter)', () => {
    it('clears the Redis atom only for BROKKR_LIVE devices and filters DEPLOYMENT_OS out', async () => {
      txRevoke.mockResolvedValue([
        tokenRow({ id: 'live-1', deviceId: 'device-live', context: DeviceTokenContext.BROKKR_LIVE }),
      ]);
      deviceFindUnique.mockResolvedValue({ zoneId: 'zone-live' });

      await service.revokeHydraOsLiveTokensForDevice('device-live', DeviceTokenRevocationReason.SUSPECTED_LEAK);
      expect(delKey).toHaveBeenCalledTimes(1);
      expect(delKey).toHaveBeenCalledWith('zone-live', 'device:device-live:server_token');

      delKey.mockClear();

      txRevoke.mockResolvedValue([
        tokenRow({ id: 'dep-1', deviceId: 'device-dep', context: DeviceTokenContext.DEPLOYMENT_OS }),
      ]);
      await service.revokeDeploymentTokensForDevice('device-dep', DeviceTokenRevocationReason.SUSPECTED_LEAK);
      expect(delKey).not.toHaveBeenCalled();
    });
  });
});
