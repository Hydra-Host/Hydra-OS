import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { DeviceRole, DeviceStatus } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PatchPanelRecord } from '../patch-panel.record';

describe('PatchPanelRecord', () => {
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
  const deviceId = 'dev-patch-panel-1';
  const devicePerms = new Set(['device:read', 'device:create', 'device:update', 'device:delete']);

  const fullPatchPanel = {
    id: deviceId,
    name: 'PHX1-PP-1',
    nickname: null,
    systemSerial: null,
    chassisSerial: null,
    serial: null,
    baseboardSerial: null,
    systemUuid: null,
    productSku: null,
    assetTag: null,
    description: null,
    role: DeviceRole.PatchPanel,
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
    patchPanel: {
      id: 'patch-panel-1',
      panelType: 'fiber',
      portCount: 24,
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

  const queryRaw = vi.fn();
  const executeRaw = vi.fn();
  const transaction = vi.fn();
  const client = { device: mockDelegate, $queryRaw: queryRaw, $executeRaw: executeRaw, $transaction: transaction };

  const configure = (permissions: Set<string>) =>
    ActiveRecordRegistry.configureForTest(client, () => ({
      organizationId: orgId,
      permissions,
    }));

  beforeEach(() => {
    vi.resetAllMocks();
    queryRaw.mockResolvedValue([{ cables: 0n }]);
    transaction.mockImplementation((fn: (tx: typeof client) => Promise<unknown>) => fn(client));
    configure(devicePerms);
  });

  afterEach(() => vi.resetAllMocks());

  describe('findByDeviceIdOrThrow', () => {
    it('pins the query to role=PatchPanel + the caller supplierId', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullPatchPanel);
      const record = await PatchPanelRecord.findByDeviceIdOrThrow(deviceId);

      expect(record.data.id).toBe(deviceId);
      const call = mockDelegate.findFirst.mock.calls[0][0];
      expect(call.where).toMatchObject({ id: deviceId, supplierId: orgId, role: DeviceRole.PatchPanel });
    });

    it('throws NotFoundException when nothing matches the scope', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await expect(PatchPanelRecord.findByDeviceIdOrThrow('missing')).rejects.toThrow(NotFoundException);
    });

    it('cross-tenant isolation: a foreign-supplier device is invisible', async () => {
      mockDelegate.findFirst.mockImplementation((args: { where: { supplierId?: unknown } }) =>
        Promise.resolve(
          args.where.supplierId === 'other-tenant' ? { ...fullPatchPanel, supplierId: 'other-tenant' } : null,
        ),
      );
      await expect(PatchPanelRecord.findByDeviceIdOrThrow(deviceId)).rejects.toThrow(NotFoundException);
    });

    it('rejects when the caller lacks device:read', async () => {
      configure(new Set());
      await expect(PatchPanelRecord.findByDeviceIdOrThrow(deviceId)).rejects.toThrow();
      expect(mockDelegate.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('decommissionByDeviceId', () => {
    it('soft-deletes (deletedAt + MAINTENANCE) scoped to role=PatchPanel + supplier', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullPatchPanel);
      mockDelegate.update.mockResolvedValue({
        ...fullPatchPanel,
        deletedAt: new Date(),
        status: DeviceStatus.MAINTENANCE,
      });

      await PatchPanelRecord.decommissionByDeviceId(deviceId);

      const call = mockDelegate.update.mock.calls[0][0];
      expect(call.data.status).toBe(DeviceStatus.MAINTENANCE);
      expect(call.data.deletedAt).toBeInstanceOf(Date);
      expect(call.where).toMatchObject({ id: deviceId, supplierId: orgId, role: DeviceRole.PatchPanel });
    });

    it('refuses while a connected cable lands on one of its ports, failing the transaction that tombstoned it', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullPatchPanel);
      mockDelegate.update.mockResolvedValue({ ...fullPatchPanel, deletedAt: new Date() });
      queryRaw.mockResolvedValue([{ cables: 1n }]);

      await expect(PatchPanelRecord.decommissionByDeviceId(deviceId)).rejects.toThrow(UnprocessableEntityException);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(mockDelegate.update).toHaveBeenCalledTimes(1);
      expect(mockDelegate.update.mock.invocationCallOrder[0]).toBeLessThan(queryRaw.mock.invocationCallOrder[0]);
    });

    it('soft-deletes its remaining cables after the connected-cable check, in the same transaction', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullPatchPanel);
      mockDelegate.update.mockResolvedValue({ ...fullPatchPanel, deletedAt: new Date() });

      await PatchPanelRecord.decommissionByDeviceId(deviceId);

      const [[sql, ports]] = executeRaw.mock.calls;
      expect(sql.join('')).toContain('UPDATE "Cable"');
      expect(ports.values).toContainEqual([deviceId]);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(executeRaw.mock.invocationCallOrder[0]).toBeGreaterThan(queryRaw.mock.invocationCallOrder[0]);
    });

    it('throws NotFoundException without counting cables when no live patch panel matches', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);

      await expect(PatchPanelRecord.decommissionByDeviceId(deviceId)).rejects.toThrow(NotFoundException);
      expect(mockDelegate.update).not.toHaveBeenCalled();
      expect(queryRaw).not.toHaveBeenCalled();
    });

    it('rejects when the caller lacks device:delete', async () => {
      configure(new Set(['device:read']));
      await expect(PatchPanelRecord.decommissionByDeviceId(deviceId)).rejects.toThrow();
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });
  });

  describe('listPaginated', () => {
    it('lists live devices of every status by default', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(0);

      await PatchPanelRecord.listPaginated({ page: 1 });

      const call = mockDelegate.findMany.mock.calls[0][0];
      expect(call.where).toMatchObject({ role: DeviceRole.PatchPanel, deletedAt: null });
      expect(call.where).not.toHaveProperty('status');
    });

    it('applies the shared device filters', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(0);

      await PatchPanelRecord.listPaginated({
        page: 1,
        zoneId: 'zone-1',
        deviceModelId: 'model-1',
        status: DeviceStatus.PLANNED,
        unracked: true,
      });

      const call = mockDelegate.findMany.mock.calls[0][0];
      expect(call.where).toMatchObject({
        role: DeviceRole.PatchPanel,
        zoneId: 'zone-1',
        deviceModelId: 'model-1',
        status: DeviceStatus.PLANNED,
        NOT: { rackAssignment: { is: { deletedAt: null } } },
      });
    });

    it('decommissioned listing shows tombstoned rows regardless of status', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(0);

      await PatchPanelRecord.listPaginated({ page: 1, decommissioned: true });

      const call = mockDelegate.findMany.mock.calls[0][0];
      expect(call.where).toMatchObject({ role: DeviceRole.PatchPanel, deletedAt: { not: null } });
      expect(call.where).not.toHaveProperty('status');
    });
  });

  describe('updateByDeviceId', () => {
    it('sanitizes nickname and writes PatchPanel fields through the extension', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullPatchPanel);
      mockDelegate.update.mockResolvedValue({
        ...fullPatchPanel,
        nickname: 'scriptxscript',
        patchPanel: { ...fullPatchPanel.patchPanel, portCount: 48, panelType: 'copper' },
      });

      await PatchPanelRecord.updateByDeviceId(deviceId, {
        nickname: '<script>x</script>',
        portCount: 48,
        panelType: 'copper',
      });

      const call = mockDelegate.update.mock.calls[0][0];
      expect(call.data.nickname).not.toMatch(/[<>]/);
      expect(call.data.patchPanel).toEqual({ update: { portCount: 48, panelType: 'copper' } });
    });

    it('stores null when sanitization strips the nickname to empty', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullPatchPanel);
      mockDelegate.update.mockResolvedValue(fullPatchPanel);

      await PatchPanelRecord.updateByDeviceId(deviceId, { nickname: '<>' });

      const call = mockDelegate.update.mock.calls[0][0];
      expect(call.data.nickname).toBeNull();
    });

    it('rejects when the caller lacks device:update', async () => {
      configure(new Set(['device:read']));
      await expect(PatchPanelRecord.updateByDeviceId(deviceId, { portCount: 1 })).rejects.toThrow();
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });
  });
});
