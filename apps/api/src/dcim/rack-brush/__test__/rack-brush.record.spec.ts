import { NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { DeviceRole, DeviceStatus } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RackBrushRecord } from '../rack-brush.record';

describe('RackBrushRecord', () => {
  const mockDelegate = {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  };

  const orgId = 'org-1';
  const deviceId = 'dev-rack-brush-1';
  const devicePerms = new Set(['device:read', 'device:create', 'device:update', 'device:delete']);

  const fullRackBrush = {
    id: deviceId,
    name: 'PHX1-BR-1',
    nickname: null,
    systemSerial: null,
    chassisSerial: null,
    serial: null,
    baseboardSerial: null,
    systemUuid: null,
    productSku: null,
    assetTag: null,
    description: null,
    role: DeviceRole.RackBrush,
    status: DeviceStatus.ACTIVE,
    egressType: null,
    architecture: null,
    uefiBoot: null,
    secureBootEnabled: null,
    iommuEnabled: null,
    sriovEnabled: null,
    zoneId: 'zone-1',
    organizationId: null,
    supplierId: orgId,
    deviceModelId: null,
    deletedAt: null as Date | null,
    createdAt: new Date(),
    updatedAt: new Date(),
    rackBrush: {
      id: 'rack-brush-1',
      brushMaterial: 'nylon',
      rackUnitHeight: 1,
    },
    supplier: { id: orgId, name: 'Acme Supply' },
    zone: { id: 'zone-1', name: 'PHX1', uuidSuffix: 'abcde', region: null },
    deviceModel: null,
    rackAssignment: null,
    _count: {
      interfaces: 0,
      consolePorts: 0,
      consoleServerPorts: 0,
      powerPorts: 0,
      powerOutlets: 0,
      frontPorts: 0,
      rearPorts: 0,
    },
  };

  const executeRaw = vi.fn();
  const transaction = vi.fn();
  const client = { device: mockDelegate, $executeRaw: executeRaw, $transaction: transaction };
  const configure = (permissions: Set<string>) =>
    ActiveRecordRegistry.configureForTest(client, () => ({ organizationId: orgId, permissions }));

  beforeEach(() => {
    vi.resetAllMocks();
    transaction.mockImplementation((fn: (tx: typeof client) => Promise<unknown>) => fn(client));
    configure(devicePerms);
  });

  afterEach(() => vi.resetAllMocks());

  describe('findByDeviceIdOrThrow', () => {
    it('pins the query to role=RackBrush + the caller supplierId', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullRackBrush);
      const record = await RackBrushRecord.findByDeviceIdOrThrow(deviceId);

      expect(record.data.id).toBe(deviceId);
      const call = mockDelegate.findFirst.mock.calls[0][0];
      expect(call.where).toMatchObject({ id: deviceId, supplierId: orgId, role: DeviceRole.RackBrush });
    });

    it('throws NotFoundException when nothing matches the scope', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await expect(RackBrushRecord.findByDeviceIdOrThrow('missing')).rejects.toThrow(NotFoundException);
    });

    it('cross-tenant isolation: a foreign-supplier device is invisible', async () => {
      mockDelegate.findFirst.mockImplementation((args: { where: { supplierId?: unknown } }) =>
        Promise.resolve(
          args.where.supplierId === 'other-tenant' ? { ...fullRackBrush, supplierId: 'other-tenant' } : null,
        ),
      );
      await expect(RackBrushRecord.findByDeviceIdOrThrow(deviceId)).rejects.toThrow(NotFoundException);
    });

    it('rejects when the caller lacks device:read', async () => {
      configure(new Set());
      await expect(RackBrushRecord.findByDeviceIdOrThrow(deviceId)).rejects.toThrow();
      expect(mockDelegate.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('decommissionByDeviceId', () => {
    it('soft-deletes (deletedAt + MAINTENANCE) scoped to role=RackBrush + supplier', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullRackBrush);
      mockDelegate.update.mockResolvedValue({
        ...fullRackBrush,
        deletedAt: new Date(),
        status: DeviceStatus.MAINTENANCE,
      });

      await RackBrushRecord.decommissionByDeviceId(deviceId);

      const call = mockDelegate.update.mock.calls[0][0];
      expect(call.data.status).toBe(DeviceStatus.MAINTENANCE);
      expect(call.data.deletedAt).toBeInstanceOf(Date);
      expect(call.where).toMatchObject({ id: deviceId, supplierId: orgId, role: DeviceRole.RackBrush });
    });

    it('soft-deletes its cables after the device stamp, in the same transaction, so the far ports free up', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullRackBrush);
      mockDelegate.update.mockResolvedValue({ ...fullRackBrush, deletedAt: new Date() });

      await RackBrushRecord.decommissionByDeviceId(deviceId);

      const [[sql, ports]] = executeRaw.mock.calls;
      expect(sql.join('')).toContain('UPDATE "Cable"');
      expect(ports.values).toContainEqual([deviceId]);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(executeRaw.mock.invocationCallOrder[0]).toBeGreaterThan(mockDelegate.update.mock.invocationCallOrder[0]);
    });

    it('rejects when the caller lacks device:delete', async () => {
      configure(new Set(['device:read']));
      await expect(RackBrushRecord.decommissionByDeviceId(deviceId)).rejects.toThrow();
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });
  });

  describe('listPaginated', () => {
    it('lists live devices of every status by default', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(0);

      await RackBrushRecord.listPaginated({ page: 1 });

      const call = mockDelegate.findMany.mock.calls[0][0];
      expect(call.where).toMatchObject({ role: DeviceRole.RackBrush, deletedAt: null });
      expect(call.where).not.toHaveProperty('status');
    });

    it('applies the shared device filters', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(0);

      await RackBrushRecord.listPaginated({
        page: 1,
        zoneId: 'zone-1',
        deviceModelId: 'model-1',
        status: DeviceStatus.PLANNED,
        unracked: true,
      });

      const call = mockDelegate.findMany.mock.calls[0][0];
      expect(call.where).toMatchObject({
        role: DeviceRole.RackBrush,
        zoneId: 'zone-1',
        deviceModelId: 'model-1',
        status: DeviceStatus.PLANNED,
        NOT: { rackAssignment: { is: { deletedAt: null } } },
      });
    });

    it('decommissioned listing shows tombstoned rows regardless of status', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(0);

      await RackBrushRecord.listPaginated({ page: 1, decommissioned: true });

      const call = mockDelegate.findMany.mock.calls[0][0];
      expect(call.where).toMatchObject({ role: DeviceRole.RackBrush, deletedAt: { not: null } });
      expect(call.where).not.toHaveProperty('status');
    });
  });

  describe('updateByDeviceId', () => {
    it('sanitizes nickname and writes RackBrush fields through the extension', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullRackBrush);
      mockDelegate.update.mockResolvedValue({
        ...fullRackBrush,
        nickname: 'scriptxscript',
        rackBrush: { ...fullRackBrush.rackBrush, brushMaterial: 'polypropylene', rackUnitHeight: 2 },
      });

      await RackBrushRecord.updateByDeviceId(deviceId, {
        nickname: '<script>x</script>',
        brushMaterial: 'polypropylene',
        rackUnitHeight: 2,
      });

      const call = mockDelegate.update.mock.calls[0][0];
      expect(call.data.nickname).not.toMatch(/[<>]/);
      expect(call.data.rackBrush).toEqual({ update: { brushMaterial: 'polypropylene', rackUnitHeight: 2 } });
    });

    it('stores null when sanitization strips the nickname to empty', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullRackBrush);
      mockDelegate.update.mockResolvedValue(fullRackBrush);

      await RackBrushRecord.updateByDeviceId(deviceId, { nickname: '<>' });

      const call = mockDelegate.update.mock.calls[0][0];
      expect(call.data.nickname).toBeNull();
    });

    it('rejects when the caller lacks device:update', async () => {
      configure(new Set(['device:read']));
      await expect(RackBrushRecord.updateByDeviceId(deviceId, { rackUnitHeight: 1 })).rejects.toThrow();
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });
  });
});
