import { BadRequestException } from '@nestjs/common';
import {
  DeviceSecretActorType,
  DeviceSecretAuditEventType,
  DeviceSecretKind,
  DeviceSecretPurpose,
} from '@repo/database';
import { Buffer } from 'node:buffer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sealDeviceSecret } from '../device-secret.crypto';
import { DeviceSecretService } from '../device-secret.service';

vi.mock('../device-secret.crypto', () => ({
  sealDeviceSecret: vi.fn().mockReturnValue({
    ephPub: Buffer.from('eph'),
    ciphertext: Buffer.from('ct'),
    tag: Buffer.from('tag'),
  }),
}));

const sealDeviceSecretMock = vi.mocked(sealDeviceSecret);

const ENROLLMENT = { id: 'zk-1', zonePub: Buffer.from('zonepub'), generation: 5 };
const USER_ACTOR = { type: DeviceSecretActorType.USER, id: 'user-1' };

function deviceSecretClient() {
  return {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn().mockResolvedValue({}),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    updateManyAndReturn: vi.fn().mockResolvedValue([]),
  };
}

function makeHarness(opts?: { enrollmentGen?: number | null; privateKey?: Buffer | null }) {
  const prismaDeviceSecret = deviceSecretClient();
  const txDeviceSecret = deviceSecretClient();
  const txDevice = { findUnique: vi.fn().mockResolvedValue({ zoneId: 'zone-tx' }) };
  const tx = {
    $executeRaw: vi.fn().mockResolvedValue(undefined),
    deviceSecret: txDeviceSecret,
    device: txDevice,
  };
  const prismaDevice = { findUnique: vi.fn().mockResolvedValue({ zoneId: 'zone-1' }) };
  const prisma = {
    deviceSecret: prismaDeviceSecret,
    device: prismaDevice,
    $transaction: vi.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
  };
  const enrollmentGen = opts?.enrollmentGen === undefined ? ENROLLMENT.generation : opts.enrollmentGen;
  const privateKey = opts?.privateKey === undefined ? Buffer.from('hubpriv') : opts.privateKey;
  const zoneCryptoConfig = { isAvailable: privateKey !== null, privateKey };
  const findEnrollmentByZoneId = vi
    .fn()
    .mockResolvedValue(enrollmentGen === null ? null : { ...ENROLLMENT, generation: enrollmentGen });
  const zoneCryptoRepository = { findEnrollmentByZoneId };
  const auditRecord = vi.fn().mockResolvedValue(undefined);
  const audit = { record: auditRecord };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new DeviceSecretService(
    prisma as never,
    zoneCryptoConfig as never,
    zoneCryptoRepository as never,
    audit as never,
    logger as never,
  );
  return {
    service,
    auditRecord,
    findEnrollmentByZoneId,
    prisma,
    tx,
    prismaDeviceSecret,
    txDeviceSecret,
    prismaDevice,
    txDevice,
    logger,
  };
}

const SECRET = { user: 'admin', pass: 'p' };

describe('DeviceSecretService.invalidateAll', () => {
  beforeEach(() => vi.clearAllMocks());

  it('snapshots the live ids first, then stamps exactly those ids and audits every one', async () => {
    const { service, auditRecord, prismaDeviceSecret } = makeHarness();
    const invalidated = [
      { id: 'row-1', purpose: DeviceSecretPurpose.BMC, kind: DeviceSecretKind.USER, version: 1 },
      { id: 'row-2', purpose: DeviceSecretPurpose.BMC, kind: DeviceSecretKind.KEY, version: 2 },
      { id: 'row-3', purpose: DeviceSecretPurpose.CONSOLE, kind: DeviceSecretKind.TOKEN, version: 1 },
    ];
    prismaDeviceSecret.findMany.mockResolvedValueOnce(invalidated);

    const count = await service.invalidateAll('dev-1', USER_ACTOR, 'device abandoned');

    expect(count).toBe(3);
    expect(prismaDeviceSecret.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { deviceId: 'dev-1', invalidatedAt: null } }),
    );
    expect(prismaDeviceSecret.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['row-1', 'row-2', 'row-3'] } },
      data: { invalidatedAt: expect.any(Date) },
    });
    expect(auditRecord).toHaveBeenCalledTimes(3);
    for (let i = 0; i < invalidated.length; i++) {
      expect(auditRecord.mock.calls[i][0]).toMatchObject({
        deviceId: 'dev-1',
        event: DeviceSecretAuditEventType.INVALIDATED,
        purpose: invalidated[i].purpose,
        kind: invalidated[i].kind,
        version: invalidated[i].version,
        actor: USER_ACTOR,
        payload: { cause: 'device abandoned' },
      });
    }
  });

  it('returns 0 and skips the stamp/audit when no live rows exist', async () => {
    const { service, auditRecord, prismaDeviceSecret } = makeHarness();
    prismaDeviceSecret.findMany.mockResolvedValueOnce([]);

    const count = await service.invalidateAll('dev-1', USER_ACTOR, 'nothing to do');

    expect(count).toBe(0);
    expect(prismaDeviceSecret.updateMany).not.toHaveBeenCalled();
    expect(auditRecord).not.toHaveBeenCalled();
  });

  it('runs on the supplied tx client (not this.prisma) and threads the tx into audit.record', async () => {
    const { service, auditRecord, prismaDeviceSecret, txDeviceSecret, tx } = makeHarness();
    txDeviceSecret.findMany.mockResolvedValueOnce([
      { id: 'row-1', purpose: DeviceSecretPurpose.BMC, kind: DeviceSecretKind.USER, version: 1 },
    ]);

    const count = await service.invalidateAll('dev-1', USER_ACTOR, 'soft-delete', tx as never);

    expect(count).toBe(1);
    expect(txDeviceSecret.updateMany).toHaveBeenCalledOnce();
    expect(txDeviceSecret.findMany).toHaveBeenCalledOnce();
    expect(prismaDeviceSecret.findMany).not.toHaveBeenCalled();
    expect(prismaDeviceSecret.updateMany).not.toHaveBeenCalled();
    expect(auditRecord).toHaveBeenCalledOnce();
    expect(auditRecord.mock.calls[0][1]).toBe(tx);
  });
});

describe('DeviceSecretService.listVersions (stale zone-key invalidation)', () => {
  beforeEach(() => vi.clearAllMocks());

  const STALE_ROW = {
    id: 'row-stale',
    zoneId: 'zone-1',
    keyGen: 4,
    purpose: DeviceSecretPurpose.BMC,
    kind: DeviceSecretKind.USER,
    version: 1,
  };

  type StampArgs = { where: { id: { in: string[] }; invalidatedAt?: null } };

  function raceHarness() {
    const harness = makeHarness({ enrollmentGen: 5 });
    const invalidatedAt = new Map<string, Date | null>([[STALE_ROW.id, null]]);
    const flip = ({ where }: StampArgs) =>
      where.id.in.filter((id) => (where.invalidatedAt === null ? invalidatedAt.get(id) === null : true));
    harness.prismaDeviceSecret.findMany.mockImplementation(({ where }: { where: { invalidatedAt?: null } }) =>
      Promise.resolve(where.invalidatedAt === null ? [STALE_ROW] : []),
    );
    harness.txDeviceSecret.updateMany.mockImplementation((args: StampArgs) => {
      const ids = flip(args);
      for (const id of ids) invalidatedAt.set(id, new Date());
      return Promise.resolve({ count: ids.length });
    });
    harness.txDeviceSecret.updateManyAndReturn.mockImplementation((args: StampArgs) => {
      const ids = flip(args);
      for (const id of ids) invalidatedAt.set(id, new Date());
      return Promise.resolve(ids.map((id) => ({ id })));
    });
    return harness;
  }

  it('audits a stale row once when two lists race on the same live snapshot', async () => {
    const { service, auditRecord } = raceHarness();

    await service.listVersions('dev-1');
    await service.listVersions('dev-1');

    expect(auditRecord).toHaveBeenCalledOnce();
    expect(auditRecord.mock.calls[0][0]).toMatchObject({
      deviceId: 'dev-1',
      event: DeviceSecretAuditEventType.INVALIDATED,
      version: STALE_ROW.version,
      payload: { cause: 'STALE_ZONE_KEY', sealedKeyGen: 4, currentKeyGen: 5 },
    });
  });

  it('only stamps rows that are still live, inside the audit transaction', async () => {
    const { service, prisma, txDeviceSecret, prismaDeviceSecret } = raceHarness();

    await service.listVersions('dev-1');

    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(txDeviceSecret.updateManyAndReturn).toHaveBeenCalledWith({
      where: { id: { in: [STALE_ROW.id] }, invalidatedAt: null },
      data: { invalidatedAt: expect.any(Date) },
      select: { id: true },
    });
    expect(prismaDeviceSecret.updateMany).not.toHaveBeenCalled();
  });
});

describe('DeviceSecretService.sealEphemeral', () => {
  beforeEach(() => vi.clearAllMocks());

  const EPH_ACTOR = { type: DeviceSecretActorType.USER, id: 'user-1' };

  it('binds the AAD to exactly the fields carried on the returned envelope', async () => {
    const { service } = makeHarness({ enrollmentGen: 7 });

    const envelope = await service.sealEphemeral(
      'zone-eph',
      'synthetic-dev',
      DeviceSecretPurpose.BMC,
      DeviceSecretKind.USER,
      SECRET,
      EPH_ACTOR,
    );

    expect(sealDeviceSecretMock).toHaveBeenCalledOnce();
    const aad = sealDeviceSecretMock.mock.calls[0][3];
    expect(aad).toEqual({
      zoneId: envelope.zoneId,
      zoneKeyId: envelope.zoneKeyId,
      deviceId: envelope.deviceId,
      purpose: envelope.purpose,
      kind: envelope.kind,
      keyGen: envelope.keyGen,
    });
    expect(envelope).toMatchObject({
      zoneId: 'zone-eph',
      zoneKeyId: ENROLLMENT.id,
      deviceId: 'synthetic-dev',
      purpose: DeviceSecretPurpose.BMC,
      kind: DeviceSecretKind.USER,
      keyGen: 7,
    });
  });

  it('records a fail-soft DISPATCH row for a SYSTEM actor', async () => {
    const { service, auditRecord, prisma, logger } = makeHarness({ enrollmentGen: 7 });

    const envelope = await service.sealEphemeral(
      'zone-eph',
      'synthetic-dev',
      DeviceSecretPurpose.BMC,
      DeviceSecretKind.USER,
      SECRET,
      { type: DeviceSecretActorType.SYSTEM, id: null },
    );

    expect(envelope.keyGen).toBe(7);
    expect(auditRecord).toHaveBeenCalledOnce();
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'DISPATCH',
        zoneId: 'zone-eph',
        actor: { type: 'SYSTEM', id: null },
        payload: expect.objectContaining({ ephemeral: true }),
      }),
    );
    expect(auditRecord.mock.calls[0]).toHaveLength(1);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledOnce();
    const line = logger.log.mock.calls[0][0];
    expect(line).toContain('zone zone-eph');
    expect(line).toContain('gen 7');
    expect(line).toContain('(context synthetic-dev)');
    expect(line).toContain(DeviceSecretKind.USER);
    expect(line).toContain(DeviceSecretPurpose.BMC);
  });

  it('records a device-less DISPATCH disclosure against the zone for non-system actors', async () => {
    const { service, auditRecord } = makeHarness({ enrollmentGen: 7 });

    await service.sealEphemeral(
      'zone-eph',
      'synthetic-dev',
      DeviceSecretPurpose.BMC,
      DeviceSecretKind.USER,
      SECRET,
      EPH_ACTOR,
    );

    expect(auditRecord).toHaveBeenCalledOnce();
    expect(auditRecord.mock.calls[0][0]).toMatchObject({
      deviceId: null,
      zoneId: 'zone-eph',
      event: DeviceSecretAuditEventType.DISPATCH,
      purpose: DeviceSecretPurpose.BMC,
      kind: DeviceSecretKind.USER,
      actor: EPH_ACTOR,
      requestId: 'synthetic-dev',
      payload: expect.objectContaining({ keyGen: 7, ephemeral: true, planId: 'synthetic-dev' }),
    });
  });

  it('throws SecretStorageUnavailableError when the hub key is dormant', async () => {
    const { service, findEnrollmentByZoneId, auditRecord } = makeHarness({ privateKey: null });

    await expect(
      service.sealEphemeral(
        'zone-eph',
        'synthetic-dev',
        DeviceSecretPurpose.BMC,
        DeviceSecretKind.USER,
        SECRET,
        EPH_ACTOR,
      ),
    ).rejects.toThrow(/dormant/i);
    expect(findEnrollmentByZoneId).not.toHaveBeenCalled();
    expect(sealDeviceSecretMock).not.toHaveBeenCalled();
    expect(auditRecord).not.toHaveBeenCalled();
  });

  it('throws SecretStorageUnavailableError when the zone is not enrolled', async () => {
    const { service, auditRecord } = makeHarness({ enrollmentGen: null });

    await expect(
      service.sealEphemeral(
        'zone-eph',
        'synthetic-dev',
        DeviceSecretPurpose.BMC,
        DeviceSecretKind.USER,
        SECRET,
        EPH_ACTOR,
      ),
    ).rejects.toThrow(/not enrolled/i);
    expect(sealDeviceSecretMock).not.toHaveBeenCalled();
    expect(auditRecord).not.toHaveBeenCalled();
  });
});

describe('DeviceSecretService.write (caller-supplied tx join branch)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('joins the caller tx directly: no nested $transaction, tx used throughout, tx threaded into lookups', async () => {
    const { service, prisma, tx, txDeviceSecret, txDevice, prismaDeviceSecret, prismaDevice, findEnrollmentByZoneId } =
      makeHarness();
    txDeviceSecret.findFirst.mockResolvedValueOnce(null);
    txDeviceSecret.create.mockResolvedValueOnce({
      version: 1,
      purpose: DeviceSecretPurpose.BMC,
      kind: DeviceSecretKind.USER,
      createdAt: new Date(),
      createdById: 'user-1',
      invalidatedAt: null,
    });

    await service.write('dev-1', DeviceSecretPurpose.BMC, DeviceSecretKind.USER, SECRET, 'user-1', {
      tx: tx as never,
    });

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.$executeRaw).toHaveBeenCalledOnce();
    expect(txDeviceSecret.findFirst).toHaveBeenCalledOnce();
    expect(txDeviceSecret.create).toHaveBeenCalledOnce();
    expect(prismaDeviceSecret.findFirst).not.toHaveBeenCalled();
    expect(prismaDeviceSecret.create).not.toHaveBeenCalled();
    expect(txDevice.findUnique).toHaveBeenCalledOnce();
    expect(prismaDevice.findUnique).not.toHaveBeenCalled();
    expect(findEnrollmentByZoneId).toHaveBeenCalledWith('zone-tx', tx);
  });
});

describe('DeviceSecretService.write (persisted purposes)', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([DeviceSecretPurpose.BROKKR_LIVE, DeviceSecretPurpose.DEPLOYMENT_OS])(
    'refuses to store the ephemeral token purpose %s',
    async (purpose) => {
      const { service, prisma, txDeviceSecret, findEnrollmentByZoneId } = makeHarness();

      await expect(
        service.write('dev-1', purpose, DeviceSecretKind.TOKEN, { token: 't' }, 'user-1'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(findEnrollmentByZoneId).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(txDeviceSecret.create).not.toHaveBeenCalled();
    },
  );

  it.each([DeviceSecretPurpose.BMC, DeviceSecretPurpose.CONSOLE])('stores the operator purpose %s', async (purpose) => {
    const { service, txDeviceSecret } = makeHarness();
    txDeviceSecret.findFirst.mockResolvedValueOnce(null);
    txDeviceSecret.create.mockResolvedValueOnce({
      version: 1,
      purpose,
      kind: DeviceSecretKind.USER,
      createdAt: new Date(),
      createdById: 'user-1',
      invalidatedAt: null,
    });

    await expect(service.write('dev-1', purpose, DeviceSecretKind.USER, SECRET, 'user-1')).resolves.toMatchObject({
      purpose,
    });
    expect(txDeviceSecret.create).toHaveBeenCalledOnce();
  });
});
