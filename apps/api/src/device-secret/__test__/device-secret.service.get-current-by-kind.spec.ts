import { Test, TestingModule } from '@nestjs/testing';
import {
  DeviceSecretActorType,
  DeviceSecretAuditEventType,
  DeviceSecretKind,
  DeviceSecretPurpose,
} from '@repo/database';
import { Buffer } from 'node:buffer';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ZoneCryptoConfig } from 'src/zone-crypto/zone-crypto.config';
import { ZoneCryptoRepository } from 'src/zone-crypto/zone-crypto.repository';
import { Mock, vi } from 'vitest';
import { DeviceSecretAuditService } from '../device-secret-audit.service';
import { DeviceSecretService } from '../device-secret.service';

const DEVICE_UUID = '11111111-2222-3333-4444-555555555555';
const ZONE_UUID = '22222222-3333-4444-5555-666666666666';
const KEY_UUID = '33333333-4444-5555-6666-777777777777';
const ZCTRL_ACTOR = { type: DeviceSecretActorType.BRIDGE, id: 'zctrl-a' };

function rowFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'row-1',
    deviceId: DEVICE_UUID,
    purpose: DeviceSecretPurpose.BMC,
    kind: DeviceSecretKind.USER,
    version: 2,
    zoneId: ZONE_UUID,
    zoneKeyId: KEY_UUID,
    keyGen: 5,
    invalidatedAt: null,
    ephPub: new Uint8Array(Buffer.from('eph')),
    ciphertext: new Uint8Array(Buffer.from('ct')),
    tag: new Uint8Array(Buffer.from('tag')),
    ...overrides,
  };
}

describe('DeviceSecretService.getCurrentSealedByKind', () => {
  let service: DeviceSecretService;
  let findFirst: Mock;
  let updateManyAndReturn: Mock;
  let transaction: Mock;
  let findEnrollmentByZoneId: Mock;
  let auditRecord: Mock;
  let loggerLog: Mock;

  beforeEach(async () => {
    findFirst = vi.fn();
    updateManyAndReturn = vi.fn().mockResolvedValue([{ id: 'row-1' }]);
    const tx = { deviceSecret: { updateManyAndReturn } };
    transaction = vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx));
    findEnrollmentByZoneId = vi.fn();
    auditRecord = vi.fn().mockResolvedValue(undefined);
    loggerLog = vi.fn();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DeviceSecretService,
        { provide: PrismaClient, useValue: { deviceSecret: { findFirst }, $transaction: transaction } },
        { provide: ZoneCryptoConfig, useValue: { isAvailable: true, privateKey: Buffer.alloc(32) } },
        { provide: ZoneCryptoRepository, useValue: { findEnrollmentByZoneId } },
        { provide: DeviceSecretAuditService, useValue: { record: auditRecord } },
        {
          provide: `LoggerService${DeviceSecretService.name}`,
          useValue: {
            log: loggerLog,
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            verbose: vi.fn(),
            setContext: vi.fn().mockReturnThis(),
          },
        },
      ],
    }).compile();

    service = module.get(DeviceSecretService);
  });

  afterEach(() => vi.clearAllMocks());

  it('scopes the lookup to the narrowest (device, purpose, kind) live row, newest version first', async () => {
    findFirst.mockResolvedValueOnce(rowFixture());
    findEnrollmentByZoneId.mockResolvedValueOnce({ id: KEY_UUID, generation: 5, zonePub: new Uint8Array() });

    const result = await service.getCurrentSealedByKind(
      DEVICE_UUID,
      DeviceSecretPurpose.BMC,
      DeviceSecretKind.USER,
      ZCTRL_ACTOR,
    );

    expect(findFirst).toHaveBeenCalledWith({
      where: {
        deviceId: DEVICE_UUID,
        purpose: DeviceSecretPurpose.BMC,
        kind: DeviceSecretKind.USER,
        invalidatedAt: null,
      },
      orderBy: { version: 'desc' },
    });
    expect(result).not.toBeNull();
    expect(result?.kind).toBe(DeviceSecretKind.USER);
    expect(result?.ciphertext).toBe(Buffer.from('ct').toString('base64'));
    expect(updateManyAndReturn).not.toHaveBeenCalled();
  });

  it('emits a DISPATCH audit event (with the zone-controller actor) on a successful resolve', async () => {
    findFirst.mockResolvedValueOnce(rowFixture());
    findEnrollmentByZoneId.mockResolvedValueOnce({ id: KEY_UUID, generation: 5, zonePub: new Uint8Array() });

    await service.getCurrentSealedByKind(DEVICE_UUID, DeviceSecretPurpose.BMC, DeviceSecretKind.USER, ZCTRL_ACTOR);

    expect(auditRecord).toHaveBeenCalledOnce();
    expect(auditRecord.mock.calls[0][0]).toMatchObject({
      deviceId: DEVICE_UUID,
      event: DeviceSecretAuditEventType.DISPATCH,
      purpose: DeviceSecretPurpose.BMC,
      kind: DeviceSecretKind.USER,
      version: 2,
      actor: ZCTRL_ACTOR,
      payload: { zoneId: ZONE_UUID, keyGen: 5 },
    });
  });

  it('records a DISPATCH row for a SYSTEM actor', async () => {
    findFirst.mockResolvedValueOnce(rowFixture());
    findEnrollmentByZoneId.mockResolvedValueOnce({ id: KEY_UUID, generation: 5, zonePub: new Uint8Array() });

    const result = await service.getCurrentSealedByKind(DEVICE_UUID, DeviceSecretPurpose.BMC, DeviceSecretKind.USER, {
      type: DeviceSecretActorType.SYSTEM,
      id: null,
    });

    expect(result).not.toBeNull();
    expect(auditRecord).toHaveBeenCalledOnce();
    expect(auditRecord.mock.calls[0][0]).toMatchObject({
      deviceId: DEVICE_UUID,
      event: DeviceSecretAuditEventType.DISPATCH,
      version: 2,
      actor: { type: DeviceSecretActorType.SYSTEM, id: null },
      payload: { zoneId: ZONE_UUID, keyGen: 5 },
    });
  });

  it('records the SYSTEM DISPATCH row outside a transaction', async () => {
    findFirst.mockResolvedValueOnce(rowFixture());
    findEnrollmentByZoneId.mockResolvedValueOnce({ id: KEY_UUID, generation: 5, zonePub: new Uint8Array() });

    const result = await service.getCurrentSealedByKind(DEVICE_UUID, DeviceSecretPurpose.BMC, DeviceSecretKind.USER, {
      type: DeviceSecretActorType.SYSTEM,
      id: null,
    });

    expect(result?.keyGen).toBe(5);
    expect(auditRecord.mock.calls[0]).toHaveLength(1);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('returns null when there is no live version (none written / all invalidated)', async () => {
    findFirst.mockResolvedValueOnce(null);
    const result = await service.getCurrentSealedByKind(
      DEVICE_UUID,
      DeviceSecretPurpose.BMC,
      DeviceSecretKind.USER,
      ZCTRL_ACTOR,
    );
    expect(result).toBeNull();
    expect(findEnrollmentByZoneId).not.toHaveBeenCalled();
    expect(auditRecord).not.toHaveBeenCalled();
  });

  it('invalidates, records a SYSTEM INVALIDATED event, and returns null on a superseded zone-key generation', async () => {
    findFirst.mockResolvedValueOnce(rowFixture({ keyGen: 4 }));
    findEnrollmentByZoneId.mockResolvedValueOnce({ id: KEY_UUID, generation: 5, zonePub: new Uint8Array() });

    const result = await service.getCurrentSealedByKind(
      DEVICE_UUID,
      DeviceSecretPurpose.BMC,
      DeviceSecretKind.USER,
      ZCTRL_ACTOR,
    );

    expect(result).toBeNull();
    expect(transaction).toHaveBeenCalledOnce();
    expect(updateManyAndReturn).toHaveBeenCalledWith({
      where: { id: { in: ['row-1'] }, invalidatedAt: null },
      data: { invalidatedAt: expect.any(Date) },
      select: { id: true },
    });
    expect(auditRecord).toHaveBeenCalledOnce();
    expect(auditRecord.mock.calls[0][1]).toEqual({ deviceSecret: { updateManyAndReturn } });
    expect(auditRecord.mock.calls[0][0]).toMatchObject({
      event: DeviceSecretAuditEventType.INVALIDATED,
      actor: { type: DeviceSecretActorType.SYSTEM, id: null },
      payload: { cause: 'STALE_ZONE_KEY', sealedKeyGen: 4, currentKeyGen: 5 },
    });
  });

  it('invalidates, records INVALIDATED, and returns null when the zone has no current enrollment', async () => {
    findFirst.mockResolvedValueOnce(rowFixture());
    findEnrollmentByZoneId.mockResolvedValueOnce(null);

    const result = await service.getCurrentSealedByKind(
      DEVICE_UUID,
      DeviceSecretPurpose.BMC,
      DeviceSecretKind.USER,
      ZCTRL_ACTOR,
    );

    expect(result).toBeNull();
    expect(transaction).toHaveBeenCalledOnce();
    expect(updateManyAndReturn).toHaveBeenCalledWith({
      where: { id: { in: ['row-1'] }, invalidatedAt: null },
      data: { invalidatedAt: expect.any(Date) },
      select: { id: true },
    });
    expect(auditRecord).toHaveBeenCalledOnce();
    expect(auditRecord.mock.calls[0][1]).toEqual({ deviceSecret: { updateManyAndReturn } });
    expect(auditRecord.mock.calls[0][0]).toMatchObject({
      event: DeviceSecretAuditEventType.INVALIDATED,
      payload: { cause: 'STALE_ZONE_KEY', sealedKeyGen: 5, currentKeyGen: null },
    });
  });

  it('treats only the newest SNMP version of either kind as current, so a v3 to v2c downgrade lands', async () => {
    findFirst.mockResolvedValue(
      rowFixture({ purpose: DeviceSecretPurpose.SNMP, kind: DeviceSecretKind.SNMP_V2C, version: 4 }),
    );
    findEnrollmentByZoneId.mockResolvedValue({ id: KEY_UUID, generation: 5, zonePub: new Uint8Array() });

    const v3 = await service.getCurrentSealedByKind(
      DEVICE_UUID,
      DeviceSecretPurpose.SNMP,
      DeviceSecretKind.SNMP_V3,
      ZCTRL_ACTOR,
    );
    const v2c = await service.getCurrentSealedByKind(
      DEVICE_UUID,
      DeviceSecretPurpose.SNMP,
      DeviceSecretKind.SNMP_V2C,
      ZCTRL_ACTOR,
    );

    expect(findFirst).toHaveBeenCalledWith({
      where: { deviceId: DEVICE_UUID, purpose: DeviceSecretPurpose.SNMP, invalidatedAt: null },
      orderBy: { version: 'desc' },
    });
    expect(v3).toBeNull();
    expect(v2c).toMatchObject({ kind: DeviceSecretKind.SNMP_V2C });
  });
});
