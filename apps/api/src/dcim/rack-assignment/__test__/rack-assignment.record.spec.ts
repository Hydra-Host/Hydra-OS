import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { RackFace, RackStatus } from '@repo/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RackAssignmentRecord } from '../rack-assignment.record';

describe('RackAssignmentRecord', () => {
  const orgId = 'org-1';
  const zoneId = 'zone-1';

  const rackDelegate = { findFirst: vi.fn() };
  const assignmentDelegate = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    updateManyAndReturn: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };
  const deviceDelegate = { findUnique: vi.fn() };
  const $queryRaw = vi.fn();
  const client = {
    rack: rackDelegate,
    deviceRackAssignment: assignmentDelegate,
    device: deviceDelegate,
    $queryRaw,
    $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(client),
  };

  const rack = {
    id: 'rack-1',
    name: 'PHX1-A2',
    facilityId: '15',
    status: RackStatus.ACTIVE,
    roleId: null,
    role: null,
    heightU: 42,
    startingUnit: 1,
    description: null,
    serial: null,
    assetTag: null,
    zoneId,
    zone: { id: zoneId, name: 'PHX1', region: null },
    organizationId: orgId,
    organization: { id: orgId, name: 'Hydra' },
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
  };

  const assignmentRow = {
    id: 'assign-1',
    deviceId: 'dev-1',
    rackId: 'rack-1',
    position: null,
    face: RackFace.FRONT,
    heightU: 0,
    deletedAt: null,
    device: { id: 'dev-1', name: 'pdu-a', role: 'PDU', deviceModel: null },
    rack: { id: 'rack-1', name: 'PHX1-A2', heightU: 42, startingUnit: 1, zone: { id: zoneId, name: 'PHX1' } },
  };

  const unrackedPdu = { zoneId, deviceModel: { heightU: null }, rackAssignment: null };

  beforeEach(() => {
    vi.resetAllMocks();
    ActiveRecordRegistry.configureForTest(client, () => ({
      organizationId: orgId,
      permissions: new Set(['dcim:read', 'dcim:update']),
    }));
    rackDelegate.findFirst.mockResolvedValue(rack);
    assignmentDelegate.findMany.mockResolvedValue([]);
    assignmentDelegate.updateManyAndReturn.mockResolvedValue([]);
    assignmentDelegate.create.mockResolvedValue({ id: 'assign-1' });
    $queryRaw.mockResolvedValue([{ id: 'rack-1', heightU: 42, startingUnit: 1, zoneId }]);
  });

  describe('assign', () => {
    it('racks a device of the caller org without a position as a 0U device', async () => {
      deviceDelegate.findUnique.mockResolvedValue(unrackedPdu);
      assignmentDelegate.findUniqueOrThrow.mockResolvedValue(assignmentRow);

      const record = await RackAssignmentRecord.assign({ rackId: 'rack-1', deviceId: 'dev-1' });

      expect(deviceDelegate.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'dev-1', supplierId: orgId, deletedAt: null } }),
      );
      expect(assignmentDelegate.create).toHaveBeenCalledWith({
        data: { rackId: 'rack-1', deviceId: 'dev-1', position: null, face: RackFace.FRONT, heightU: 0 },
        select: { id: true },
      });
      expect(assignmentDelegate.findMany).not.toHaveBeenCalled();
      expect(record.data.device.name).toBe('pdu-a');
    });

    it('defaults a positioned device to its model height', async () => {
      deviceDelegate.findUnique.mockResolvedValue({ ...unrackedPdu, deviceModel: { heightU: 2 } });
      assignmentDelegate.findUniqueOrThrow.mockResolvedValue({ ...assignmentRow, position: 10, heightU: 2 });

      await RackAssignmentRecord.assign({ rackId: 'rack-1', deviceId: 'dev-1', position: 10, face: RackFace.REAR });

      expect(assignmentDelegate.create.mock.calls[0][0].data).toMatchObject({
        position: 10,
        face: RackFace.REAR,
        heightU: 2,
      });
    });

    it('revives the soft-deleted row of a device that is racked again, keeping its id', async () => {
      deviceDelegate.findUnique.mockResolvedValue(unrackedPdu);
      assignmentDelegate.updateManyAndReturn.mockResolvedValue([{ id: 'assign-1' }]);
      assignmentDelegate.findUniqueOrThrow.mockResolvedValue(assignmentRow);

      const record = await RackAssignmentRecord.assign({ rackId: 'rack-1', deviceId: 'dev-1' });

      expect(assignmentDelegate.updateManyAndReturn).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { deviceId: 'dev-1', deletedAt: { not: null } },
          data: { rackId: 'rack-1', position: null, face: RackFace.FRONT, heightU: 0, deletedAt: null },
        }),
      );
      expect(assignmentDelegate.create).not.toHaveBeenCalled();
      expect(record.data.id).toBe('assign-1');
    });

    it('reads the rack of the device through its live assignment only', async () => {
      deviceDelegate.findUnique.mockResolvedValue(unrackedPdu);
      assignmentDelegate.findUniqueOrThrow.mockResolvedValue(assignmentRow);

      await RackAssignmentRecord.assign({ rackId: 'rack-1', deviceId: 'dev-1' });

      expect(deviceDelegate.findUnique.mock.calls[0][0].select.rackAssignment).toEqual({
        where: { deletedAt: null },
        select: { rackId: true },
      });
    });

    it('rejects a placement that overlaps another device on the same face', async () => {
      deviceDelegate.findUnique.mockResolvedValue(unrackedPdu);
      assignmentDelegate.findMany.mockResolvedValue([
        { position: 10, face: RackFace.FRONT, heightU: 2, device: { name: 'sw-01' } },
      ]);

      await expect(
        RackAssignmentRecord.assign({ rackId: 'rack-1', deviceId: 'dev-1', position: 11, heightU: 1 }),
      ).rejects.toThrow(new BadRequestException('U11 on the front face overlaps sw-01'));
      expect(assignmentDelegate.create).not.toHaveBeenCalled();
    });

    it('assign checks fit against the geometry read under the rack lock', async () => {
      deviceDelegate.findUnique.mockResolvedValue({ ...unrackedPdu, deviceModel: { heightU: 1 } });
      $queryRaw.mockResolvedValue([{ id: 'rack-1', heightU: 10, startingUnit: 1, zoneId }]);

      await expect(RackAssignmentRecord.assign({ rackId: 'rack-1', deviceId: 'dev-1', position: 20 })).rejects.toThrow(
        BadRequestException,
      );
      expect(assignmentDelegate.create).not.toHaveBeenCalled();
    });

    it('rejects a device from another zone', async () => {
      deviceDelegate.findUnique.mockResolvedValue({ ...unrackedPdu, zoneId: 'zone-2' });

      await expect(RackAssignmentRecord.assign({ rackId: 'rack-1', deviceId: 'dev-1' })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects a device that is already racked', async () => {
      deviceDelegate.findUnique.mockResolvedValue({ ...unrackedPdu, rackAssignment: { rackId: 'rack-9' } });

      await expect(RackAssignmentRecord.assign({ rackId: 'rack-1', deviceId: 'dev-1' })).rejects.toThrow(
        ConflictException,
      );
    });

    it('hides devices and racks of other orgs', async () => {
      deviceDelegate.findUnique.mockResolvedValue(null);
      await expect(RackAssignmentRecord.assign({ rackId: 'rack-1', deviceId: 'dev-1' })).rejects.toThrow(
        NotFoundException,
      );

      rackDelegate.findFirst.mockResolvedValue(null);
      await expect(RackAssignmentRecord.assign({ rackId: 'rack-1', deviceId: 'dev-1' })).rejects.toThrow(
        'Rack not found',
      );
    });
  });

  describe('updateById', () => {
    it('moves a device within its rack, ignoring its own current slot', async () => {
      assignmentDelegate.findFirst.mockResolvedValue({ ...assignmentRow, position: 10, heightU: 2 });
      assignmentDelegate.update.mockResolvedValue({ ...assignmentRow, position: 11, heightU: 2 });

      await RackAssignmentRecord.updateById('assign-1', { position: 11 });

      expect(assignmentDelegate.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'assign-1', rack: { organizationId: orgId }, deletedAt: null } }),
      );
      expect(assignmentDelegate.findMany.mock.calls[0][0].where).toEqual({
        rackId: 'rack-1',
        position: { not: null },
        deletedAt: null,
        device: { deletedAt: null },
        id: { not: 'assign-1' },
      });
      expect(assignmentDelegate.update.mock.calls[0][0].where).toEqual({ id: 'assign-1', deletedAt: null });
      expect(assignmentDelegate.update.mock.calls[0][0].data).toEqual({
        position: 11,
        face: RackFace.FRONT,
        heightU: 2,
      });
    });

    it('updateById checks fit against the geometry read under the rack lock', async () => {
      assignmentDelegate.findFirst.mockResolvedValue({ ...assignmentRow, position: 2, heightU: 1 });
      $queryRaw.mockResolvedValue([{ id: 'rack-1', heightU: 10, startingUnit: 1, zoneId }]);

      await expect(RackAssignmentRecord.updateById('assign-1', { position: 20 })).rejects.toThrow(BadRequestException);
      expect(assignmentDelegate.update).not.toHaveBeenCalled();
    });

    it('clears the position to turn a device into a 0U device', async () => {
      assignmentDelegate.findFirst.mockResolvedValue({ ...assignmentRow, position: 10, heightU: 1 });
      assignmentDelegate.update.mockResolvedValue(assignmentRow);

      await RackAssignmentRecord.updateById('assign-1', { position: null });

      expect(assignmentDelegate.update.mock.calls[0][0].data.position).toBeNull();
    });
  });

  describe('deleteById', () => {
    it('soft deletes the assignment of the caller org instead of deleting the row', async () => {
      assignmentDelegate.findFirst.mockResolvedValue(assignmentRow);
      assignmentDelegate.update.mockResolvedValue({ ...assignmentRow, deletedAt: new Date() });

      await RackAssignmentRecord.deleteById('assign-1');

      expect(assignmentDelegate.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { deletedAt: expect.any(Date) } }),
      );
      expect(assignmentDelegate.delete).not.toHaveBeenCalled();
    });

    it('throws NotFoundException for an assignment in another org rack', async () => {
      assignmentDelegate.findFirst.mockResolvedValue(null);
      await expect(RackAssignmentRecord.deleteById('assign-1')).rejects.toThrow(NotFoundException);
      expect(assignmentDelegate.delete).not.toHaveBeenCalled();
    });
  });
});
