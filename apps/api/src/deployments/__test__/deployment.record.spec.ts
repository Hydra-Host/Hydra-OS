import { ConflictException } from '@nestjs/common';
import { ActiveRecordRegistry, DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE } from '@repo/active-record';
import { DEPLOYMENT_ACTIVE_NICKNAME_INDEX, DeploymentType, isDeploymentNicknameTaken, Prisma } from '@repo/database';
import { uniqueViolationFromIndex } from '@repo/database/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeploymentRecord } from '../deployment.record';

// The check's query is covered where it lives (packages/database); here only the record's use of it matters.
vi.mock('@repo/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@repo/database')>()),
  isDeploymentNicknameTaken: vi.fn(),
}));
const nicknameTaken = vi.mocked(isDeploymentNicknameTaken);

const mockDelegate = {
  findUnique: vi.fn(),
  findFirst: vi.fn(),
  findMany: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
};

describe('DeploymentRecord', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest(
      { deployment: mockDelegate, deploymentLifecycleAction: mockDelegate },
      () => ({ organizationId: 'customer-1', permissions: new Set<string>(['deployment:read']) }),
    );
  });

  function buildRecord(overrides = {}) {
    return DeploymentRecord.build({
      id: 'dep-1',
      nickname: 'Test Server',
      customIpxeScript: false,
      startDate: new Date(),
      endDate: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      type: 'SELF_SERVICE',
      serverId: 'hydraos-server-1',
      baseLayerId: null,
      rescueLayerId: null,
      reservationId: 'res-1',
      scheduledInterruptionTime: null,
      isLocked: false,
      diskEncryptionEnabled: false,
      deployerId: 'user-1',
      customerId: 'customer-1',
      deploymentProjectId: 'project-1',
      ...overrides,
    });
  }

  describe('lock / unlock / toggleLock', () => {
    it('lock sets isLocked to true', () => {
      const record = buildRecord({ isLocked: false });
      record.lock();
      expect(record.data.isLocked).toBe(true);
      expect(record.isDirty).toBe(true);
    });

    it('unlock sets isLocked to false', () => {
      const record = buildRecord({ isLocked: true });
      record.unlock();
      expect(record.data.isLocked).toBe(false);
    });

    it('toggleLock flips the value', () => {
      const record = buildRecord({ isLocked: false });
      record.toggleLock();
      expect(record.data.isLocked).toBe(true);
      record.toggleLock();
      expect(record.data.isLocked).toBe(false);
    });
  });

  describe('rename', () => {
    it('sets the nickname field', () => {
      const record = buildRecord();
      record.rename('New Name');
      expect(record.data.nickname).toBe('New Name');
      expect(record.isDirty).toBe(true);
    });

    it('stores the trimmed name the nickname guard and index compare', () => {
      const record = buildRecord();
      record.rename('  box  ');
      expect(record.data.nickname).toBe('box');
    });

    it('is chainable', () => {
      const record = buildRecord();
      const result = record.rename('New Name');
      expect(result).toBe(record);
    });
  });

  describe('endDeployment', () => {
    it('sets endDate to a Date value', () => {
      const record = buildRecord();
      expect(record.data.endDate).toBeNull();
      record.endDeployment();
      expect(record.data.endDate).toBeInstanceOf(Date);
    });
  });

  describe('setScheduledInterruptionTime', () => {
    it('sets time to now + warningMs', () => {
      const mockNow = 1609459200000;
      vi.spyOn(Date, 'now').mockImplementation(() => mockNow);

      const record = buildRecord();
      record.setScheduledInterruptionTime(3600000);
      expect(record.data.scheduledInterruptionTime).toEqual(new Date(mockNow + 3600000));

      vi.restoreAllMocks();
    });
  });

  describe('updateBaseLayer', () => {
    it('sets baseLayerId and clears rescue layer', () => {
      const record = buildRecord({ rescueLayerId: 'rescue-layer-1' });
      record.updateBaseLayer('new-layer-id');

      expect(record.data.baseLayerId).toBe('new-layer-id');
      expect(record.data.rescueLayerId).toBeNull();
    });
  });

  describe('updateCustomIpxeScript', () => {
    it('sets customIpxeScript to true for a URL', () => {
      const record = buildRecord({ customIpxeScript: false });
      record.updateCustomIpxeScript('https://example.com/ipxe');
      expect(record.data.customIpxeScript).toBe(true);
    });

    it('sets customIpxeScript to false for empty string', () => {
      const record = buildRecord({ customIpxeScript: true });
      record.updateCustomIpxeScript('');
      expect(record.data.customIpxeScript).toBe(false);
    });
  });

  describe('updateDiskEncryption', () => {
    it('sets diskEncryptionEnabled to true', () => {
      const record = buildRecord({ diskEncryptionEnabled: false });
      record.updateDiskEncryption(true);
      expect(record.data.diskEncryptionEnabled).toBe(true);
    });

    it('sets diskEncryptionEnabled to false', () => {
      const record = buildRecord({ diskEncryptionEnabled: true });
      record.updateDiskEncryption(false);
      expect(record.data.diskEncryptionEnabled).toBe(false);
    });
  });

  describe('scoped finders', () => {
    it('findActiveById auto-injects customerId from context', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await DeploymentRecord.findActiveById('dep-1');
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'dep-1', endDate: null, customerId: 'customer-1' },
      });
    });

    it('findActiveByDeviceId filters by Server.deviceId via relational where + auto-injects customerId from context', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await DeploymentRecord.findActiveByDeviceId('hydraos-device-1');
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { endDate: null, server: { deviceId: 'hydraos-device-1' }, customerId: 'customer-1' },
      });
    });

    it('findActiveAggregatesForCaller hides STACK deployments from the rentals list but keeps SELF_SERVICE rentals', async () => {
      const device = () => ({ primaryIp4Id: null, primaryIp6Id: null, oobIpId: null });
      const rows = [
        { id: 'rental', type: DeploymentType.SELF_SERVICE, server: { device: device() } },
        { id: 'stack-host', type: DeploymentType.STACK, server: { device: device() } },
      ];
      mockDelegate.findMany.mockImplementation(async ({ where }: { where: { type?: { not?: DeploymentType } } }) =>
        rows.filter((row) => where.type?.not === undefined || row.type !== where.type.not),
      );

      const result = await DeploymentRecord.findActiveAggregatesForCaller();

      expect(result.map((row) => row.id)).toEqual(['rental']);
      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ endDate: null, customerId: 'customer-1' }),
        }),
      );
    });
  });

  describe('findActiveAggregatesForCaller primary IPs', () => {
    it('lists without the nested slot includes and fills every device slot from one IpAddress read', async () => {
      const ipAddress = {
        findMany: vi.fn().mockResolvedValue([{ id: 'ip-4', address: '198.51.100.4', deletedAt: null, vrf: null }]),
      };
      ActiveRecordRegistry.configureForTest({ deployment: mockDelegate, ipAddress }, () => ({
        organizationId: 'customer-1',
        permissions: new Set<string>(['deployment:read']),
      }));
      mockDelegate.findMany.mockResolvedValue([
        { id: 'dep-1', server: { device: { primaryIp4Id: 'ip-4', primaryIp6Id: null, oobIpId: null } } },
        { id: 'dep-2', server: { device: { primaryIp4Id: 'ip-4', primaryIp6Id: null, oobIpId: 'ip-4' } } },
      ]);

      const result = await DeploymentRecord.findActiveAggregatesForCaller();

      const deviceInclude = mockDelegate.findMany.mock.calls[0][0].include.server.include.device.include;
      expect(deviceInclude).not.toHaveProperty('primaryIp4');
      expect(deviceInclude).not.toHaveProperty('primaryIp6');
      expect(deviceInclude).not.toHaveProperty('oobIp');
      expect(deviceInclude).toHaveProperty('interfaces');
      expect(ipAddress.findMany).toHaveBeenCalledTimes(1);
      const ip = { id: 'ip-4', address: '198.51.100.4', deletedAt: null, vrf: null };
      expect(result[0].server.device).toMatchObject({ primaryIp4: ip, primaryIp6: null, oobIp: null });
      expect(result[1].server.device).toMatchObject({ primaryIp4: ip, primaryIp6: null, oobIp: ip });
    });
  });

  describe('cross-tenant finders (unscoped)', () => {
    it('findOneUnscoped honors an explicit customerId verbatim (no injection)', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await DeploymentRecord.findOneUnscoped({
        where: { id: 'dep-1', endDate: null, customerId: 'other-customer' },
      });
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'dep-1', endDate: null, customerId: 'other-customer' },
      });
    });

    it('findAggregateUnscoped pre-bakes the include and bypasses tenant injection', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await DeploymentRecord.findAggregateUnscoped({
        where: { endDate: null, serverId: 'hydraos-server-1', customerId: 'other-customer' },
      });
      expect(mockDelegate.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { endDate: null, serverId: 'hydraos-server-1', customerId: 'other-customer' },
          include: expect.any(Object),
        }),
      );
    });
  });

  describe('updateSshKeys', () => {
    function persistedRow(overrides = {}) {
      return {
        id: 'dep-1',
        nickname: 'Test',
        customIpxeScript: false,
        startDate: new Date(),
        endDate: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        type: 'SELF_SERVICE',
        serverId: 'hydraos-server-1',
        baseLayerId: null,
        rescueLayerId: null,
        reservationId: 'res-1',
        scheduledInterruptionTime: null,
        isLocked: false,
        diskEncryptionEnabled: false,
        deployerId: 'user-1',
        customerId: 'customer-1',
        deploymentProjectId: 'project-1',
        ...overrides,
      };
    }

    it('calls update with deleteMany + createMany scoped by record customerId and endDate: null', async () => {
      mockDelegate.findFirst.mockResolvedValue(persistedRow());
      mockDelegate.update.mockResolvedValue({});

      const record = await DeploymentRecord.findActiveById('dep-1');
      await record.updateSshKeys(['key-a', 'key-b']);

      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'dep-1', customerId: 'customer-1', endDate: null },
        data: {
          deploymentKeys: {
            deleteMany: { deploymentId: 'dep-1' },
            createMany: {
              data: expect.arrayContaining([
                expect.objectContaining({ sshKeyId: 'key-a' }),
                expect.objectContaining({ sshKeyId: 'key-b' }),
              ]),
            },
          },
        },
      });
    });

    it('uses the record customerId verbatim — does NOT inject from request context', async () => {
      mockDelegate.update.mockResolvedValue({});
      const record = DeploymentRecord.fromRow(persistedRow({ customerId: 'other-org' }));

      await record.updateSshKeys(['key-a']);

      expect(mockDelegate.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'dep-1', customerId: 'other-org', endDate: null },
        }),
      );
    });

    it('includes endDate: null in the WHERE when the record was loaded as active', async () => {
      mockDelegate.update.mockResolvedValue({});
      const record = DeploymentRecord.fromRow(persistedRow({ endDate: null }));

      await record.updateSshKeys(['key-a']);

      expect(mockDelegate.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'dep-1', customerId: 'customer-1', endDate: null }),
        }),
      );
    });

    it('still guards on endDate: null after an in-memory endDeployment() mutation', async () => {
      mockDelegate.update.mockResolvedValue({});
      const record = DeploymentRecord.fromRow(persistedRow({ endDate: null }));
      record.endDeployment();

      await record.updateSshKeys(['key-a']);

      expect(mockDelegate.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ endDate: null }),
        }),
      );
    });

    it('omits the endDate guard when the record was loaded as already-ended', async () => {
      mockDelegate.update.mockResolvedValue({});
      const record = DeploymentRecord.fromRow(persistedRow({ endDate: new Date('2025-01-01') }));

      await record.updateSshKeys(['key-a']);

      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'dep-1', customerId: 'customer-1' },
        data: expect.any(Object),
      });
    });

    it('throws NotFoundException when Prisma returns P2025 (concurrent end)', async () => {
      mockDelegate.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Record to update not found', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );
      const record = DeploymentRecord.fromRow(persistedRow({ endDate: null }));

      await expect(record.updateSshKeys(['key-a'])).rejects.toThrow('Deployment not found');
    });
  });

  describe('createWithRelations', () => {
    it('uses data.customerId verbatim — does NOT inject from request context', async () => {
      mockDelegate.create.mockResolvedValue({ id: 'new-dep' });

      await DeploymentRecord.createWithRelations({
        nickname: 'Saga-created',
        customIpxeScript: false,
        sshKeyIds: ['key-a'],
        deviceId: 'hydraos-device-1',
        baseLayerId: 'layer-1',
        deployerId: 'user-1',
        customerId: 'other-org',
        type: 'SELF_SERVICE' as any,
        reservationId: 'res-1',
        projectId: 'project-1',
      });

      expect(mockDelegate.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            customer: { connect: { id: 'other-org' } },
            server: { connect: { deviceId: 'hydraos-device-1' } },
            baseLayer: { connect: { id: 'layer-1' } },
          }),
        }),
      );
      const createArg = mockDelegate.create.mock.calls[0][0];
      expect(createArg.data).not.toHaveProperty('selectedOperatingSystem');
    });

    const createInput = {
      nickname: '  box  ',
      customIpxeScript: false,
      sshKeyIds: ['key-a'],
      deviceId: 'hydraos-device-1',
      baseLayerId: 'layer-1',
      deployerId: 'user-1',
      customerId: 'other-org',
      type: DeploymentType.SELF_SERVICE,
      projectId: 'project-1',
    };

    it('stores the trimmed nickname', async () => {
      mockDelegate.create.mockResolvedValue({ id: 'new-dep' });
      await DeploymentRecord.createWithRelations(createInput);
      expect(mockDelegate.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ nickname: 'box' }) }),
      );
    });

    it('answers 409 when the active-nickname index rejects the name', async () => {
      mockDelegate.create.mockRejectedValueOnce(uniqueViolationFromIndex(DEPLOYMENT_ACTIVE_NICKNAME_INDEX));
      const error = await DeploymentRecord.createWithRelations(createInput).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConflictException);
      expect(error).toHaveProperty('message', DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE);
    });

    it('lets another unique violation through unchanged, not as a name conflict', async () => {
      const serverTaken = uniqueViolationFromIndex('Deployment_active_server_unique');
      mockDelegate.create.mockRejectedValueOnce(serverTaken);
      await expect(DeploymentRecord.createWithRelations(createInput)).rejects.toBe(serverTaken);
    });

    it('lets a non-P2002 error through unchanged', async () => {
      const notFound = new Prisma.PrismaClientKnownRequestError('missing', { code: 'P2025', clientVersion: 'test' });
      mockDelegate.create.mockRejectedValueOnce(notFound);
      await expect(DeploymentRecord.createWithRelations(createInput)).rejects.toBe(notFound);
    });
  });

  describe('endDeploymentIfNotLocked', () => {
    it('ends an unlocked deployment by setting endDate', () => {
      const record = buildRecord({ isLocked: false, endDate: null });
      record.endDeploymentIfNotLocked();
      expect(record.data.endDate).toBeInstanceOf(Date);
      expect(record.isDirty).toBe(true);
    });

    it('throws BadRequestException on a locked deployment', () => {
      const record = buildRecord({ isLocked: true, endDate: null });
      expect(() => record.endDeploymentIfNotLocked()).toThrow('Cannot end deployment: deployment is locked');
      expect(record.data.endDate).toBeNull();
    });

    it('is chainable', () => {
      const record = buildRecord({ isLocked: false });
      const result = record.endDeploymentIfNotLocked();
      expect(result).toBe(record);
    });
  });

  describe('setRescueLayer', () => {
    it('sets rescueLayerId when id provided', () => {
      const record = buildRecord({ rescueLayerId: null });
      record.setRescueLayer('rescue-layer-1');
      expect(record.data.rescueLayerId).toBe('rescue-layer-1');
      expect(record.isDirty).toBe(true);
    });

    it('clears rescueLayerId when null', () => {
      const record = buildRecord({ rescueLayerId: 'rescue-layer-1' });
      record.setRescueLayer(null);
      expect(record.data.rescueLayerId).toBeNull();
      expect(record.isDirty).toBe(true);
    });

    it('is chainable', () => {
      const record = buildRecord();
      const result = record.setRescueLayer('rescue-layer-1');
      expect(result).toBe(record);
    });
  });

  describe('_scopeWhere (active-only update guard)', () => {
    function persistedRow(overrides = {}) {
      return {
        id: 'dep-1',
        nickname: 'Test',
        customIpxeScript: false,
        startDate: new Date(),
        endDate: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        type: 'SELF_SERVICE',
        serverId: 'hydraos-server-1',
        baseLayerId: null,
        rescueLayerId: null,
        reservationId: 'res-1',
        scheduledInterruptionTime: null,
        isLocked: false,
        diskEncryptionEnabled: false,
        deployerId: 'user-1',
        customerId: 'customer-1',
        deploymentProjectId: 'project-1',
        ...overrides,
      };
    }

    it('save() on an active record includes endDate: null in the WHERE', async () => {
      mockDelegate.update.mockResolvedValue(persistedRow({ rescueLayerId: 'rescue-layer-1' }));
      const record = DeploymentRecord.fromRow(persistedRow({ endDate: null }));
      record.setRescueLayer('rescue-layer-1');
      await record.save();

      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'dep-1', customerId: 'customer-1', endDate: null },
        data: { rescueLayerId: 'rescue-layer-1' },
      });
    });

    it('save() on the active→ended transition still WHEREs on endDate: null (atomic transition)', async () => {
      mockDelegate.update.mockResolvedValue(persistedRow({ endDate: new Date('2025-06-01') }));
      const record = DeploymentRecord.fromRow(persistedRow({ endDate: null }));
      record.endDeployment();
      await record.save();

      expect(mockDelegate.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'dep-1', customerId: 'customer-1', endDate: null },
        }),
      );
    });

    it('save() answers 409 when the active-nickname index rejects a rename', async () => {
      mockDelegate.update.mockRejectedValueOnce(uniqueViolationFromIndex(DEPLOYMENT_ACTIVE_NICKNAME_INDEX));
      const record = DeploymentRecord.fromRow(persistedRow());
      record.rename('taken');
      const error = await record.save().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConflictException);
      expect(error).toHaveProperty('message', DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE);
    });

    it('save() lets another unique violation and non-P2002 errors through unchanged', async () => {
      const record = DeploymentRecord.fromRow(persistedRow());
      record.rename('free');
      const sshKeyTaken = uniqueViolationFromIndex('DeploymentKey_pkey');
      mockDelegate.update.mockRejectedValueOnce(sshKeyTaken);
      await expect(record.save()).rejects.toBe(sshKeyTaken);
      const unreachable = new Error('connection reset');
      mockDelegate.update.mockRejectedValueOnce(unreachable);
      await expect(record.save()).rejects.toBe(unreachable);
    });

    it('save() on a record loaded as already-ended does NOT add endDate: null', async () => {
      mockDelegate.update.mockResolvedValue(
        persistedRow({ endDate: new Date('2025-01-01'), nickname: 'archived-name' }),
      );
      const record = DeploymentRecord.fromRow(persistedRow({ endDate: new Date('2025-01-01') }));
      record.rename('archived-name');
      await record.save();

      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'dep-1', customerId: 'customer-1' },
        data: { nickname: 'archived-name' },
      });
    });
  });

  describe('assertNicknameAvailable', () => {
    it('asks the shared check with the organization, the name and the deployment under rename', async () => {
      nicknameTaken.mockResolvedValue(false);
      await expect(DeploymentRecord.assertNicknameAvailable('customer-1', '  Box ', 'dep-1')).resolves.toBeUndefined();
      expect(nicknameTaken).toHaveBeenCalledWith(ActiveRecordRegistry.client, {
        customerId: 'customer-1',
        nickname: '  Box ',
        exceptDeploymentId: 'dep-1',
      });
    });

    it('throws ConflictException when the shared check reports the name taken', async () => {
      nicknameTaken.mockResolvedValue(true);
      await expect(DeploymentRecord.assertNicknameAvailable('customer-1', 'box')).rejects.toThrow(
        new ConflictException(DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE),
      );
    });
  });
});
