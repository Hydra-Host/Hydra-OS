import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import {
  CableLengthUnit,
  CableSide,
  CableStatus,
  CableTerminationType,
  CableType,
  InterfaceType,
  Prisma,
  TagObjectType,
} from '@repo/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CablePresenter } from '../cable.presenter';
import { CableRecord } from '../cable.record';

describe('CableRecord', () => {
  const mockDelegate = {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };

  const portDelegates = {
    interface: { findMany: vi.fn() },
    consolePort: { findMany: vi.fn() },
    consoleServerPort: { findMany: vi.fn() },
    powerPort: { findMany: vi.fn() },
    powerOutlet: { findMany: vi.fn() },
    frontPort: { findMany: vi.fn() },
    rearPort: { findMany: vi.fn() },
    cableTermination: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    circuitTermination: { findMany: vi.fn(), findFirst: vi.fn() },
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
  };
  const client = {
    cable: mockDelegate,
    ...portDelegates,
    $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(client)),
  };
  const sqlText = (args: unknown[]) =>
    args
      .map((arg) =>
        Array.isArray(arg) ? arg.join(' ') : typeof arg === 'object' && arg !== null && 'text' in arg ? arg.text : '',
      )
      .join(' ');
  let deadEnds = 0;
  let cableLive = true;

  const validTerminations = [
    { cableSide: CableSide.A, terminationType: CableTerminationType.INTERFACE, terminationId: 'if-1' },
    { cableSide: CableSide.B, terminationType: CableTerminationType.INTERFACE, terminationId: 'if-2' },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    deadEnds = 0;
    cableLive = true;
    portDelegates.$queryRaw.mockImplementation(async (...args: unknown[]) => {
      const text = sqlText(args);
      if (text.includes('FOR UPDATE')) return cableLive ? [{ id: 'cable-1' }] : [];
      if (text.includes('AS count FROM')) {
        const ends = text.match(/WHERE p\."id" =|FROM "CircuitTermination" WHERE/g)?.length ?? 0;
        return [{ count: ends - deadEnds }];
      }
      return [];
    });
    portDelegates.cableTermination.findFirst.mockResolvedValue(null);
    ActiveRecordRegistry.configureForTest(client, () => ({
      organizationId: 'org-1',
      permissions: new Set(['dcim:read', 'dcim:create', 'dcim:update', 'dcim:delete']),
    }));
  });

  describe('createWithTerminations', () => {
    it('creates a cable with valid terminations', async () => {
      const created = {
        id: 'cable-1',
        type: null,
        status: CableStatus.CONNECTED,
        label: null,
        color: null,
        length: null,
        lengthUnit: null,
        description: null,
        cableDetails: null,
        terminations: validTerminations,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      mockDelegate.create.mockResolvedValue(created);

      const result = await CableRecord.createWithTerminations({ terminations: validTerminations });
      expect(result.data.id).toBe('cable-1');
      expect(mockDelegate.create).toHaveBeenCalled();
    });

    it('rejects cable with length but no lengthUnit', async () => {
      await expect(
        CableRecord.createWithTerminations({ length: 10, lengthUnit: null, terminations: validTerminations }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        CableRecord.createWithTerminations({ length: 10, lengthUnit: null, terminations: validTerminations }),
      ).rejects.toThrow('Length unit is required when length is set');
    });

    it('rejects self-connection', async () => {
      const selfTerminations = [
        { cableSide: CableSide.A, terminationType: CableTerminationType.INTERFACE, terminationId: 'if-1' },
        { cableSide: CableSide.B, terminationType: CableTerminationType.INTERFACE, terminationId: 'if-1' },
      ];

      await expect(CableRecord.createWithTerminations({ terminations: selfTerminations })).rejects.toThrow(
        'Cannot connect an object to itself',
      );
    });

    it('lands an interface on a circuit side', () => {
      expect(() =>
        CableRecord.validateTerminations([
          { cableSide: CableSide.A, terminationType: CableTerminationType.INTERFACE, terminationId: 'if-1' },
          { cableSide: CableSide.B, terminationType: CableTerminationType.CIRCUIT_TERMINATION, terminationId: 'ct-1' },
        ]),
      ).not.toThrow();
    });

    it('rejects a power port on a circuit side', () => {
      expect(() =>
        CableRecord.validateTerminations([
          { cableSide: CableSide.A, terminationType: CableTerminationType.POWER_PORT, terminationId: 'pp-1' },
          { cableSide: CableSide.B, terminationType: CableTerminationType.CIRCUIT_TERMINATION, terminationId: 'ct-1' },
        ]),
      ).toThrow(/Incompatible termination types/);
    });

    it('rejects a circuit side that ends on a provider network', async () => {
      portDelegates.interface.findMany.mockResolvedValue([{ id: 'if-1' }]);
      portDelegates.circuitTermination.findMany.mockResolvedValue([{ id: 'ct-1', termSide: 'A', circuit: {} }]);
      portDelegates.circuitTermination.findFirst.mockResolvedValue({ id: 'ct-1' });

      await expect(
        CableRecord.createWithTerminations({
          terminations: [
            { cableSide: CableSide.A, terminationType: CableTerminationType.INTERFACE, terminationId: 'if-1' },
            {
              cableSide: CableSide.B,
              terminationType: CableTerminationType.CIRCUIT_TERMINATION,
              terminationId: 'ct-1',
            },
          ],
        }),
      ).rejects.toThrow('Circuit terminations attached to a provider network may not be cabled');
      expect(portDelegates.circuitTermination.findFirst).toHaveBeenCalledWith({
        where: { id: { in: ['ct-1'] }, providerNetworkId: { not: null }, deletedAt: null },
        select: { id: true },
      });
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('rejects incompatible termination types', async () => {
      const incompatibleTerminations = [
        { cableSide: CableSide.A, terminationType: CableTerminationType.POWER_PORT, terminationId: 'pp-1' },
        { cableSide: CableSide.B, terminationType: CableTerminationType.CONSOLE_PORT, terminationId: 'cp-1' },
      ];

      await expect(CableRecord.createWithTerminations({ terminations: incompatibleTerminations })).rejects.toThrow(
        /Incompatible termination types/,
      );
    });

    it('allows compatible types (INTERFACE to INTERFACE)', async () => {
      const created = {
        id: 'cable-1',
        type: null,
        status: 'CONNECTED',
        label: null,
        color: null,
        length: null,
        lengthUnit: null,
        description: null,
        cableDetails: null,
        terminations: validTerminations,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      mockDelegate.create.mockResolvedValue(created);

      const result = await CableRecord.createWithTerminations({ terminations: validTerminations });
      expect(result.data.id).toBe('cable-1');
    });

    it('rejects a port already terminated by another cable (409, no insert)', async () => {
      portDelegates.cableTermination.findFirst.mockResolvedValue({
        terminationType: CableTerminationType.INTERFACE,
        terminationId: 'if-1',
      });

      await expect(CableRecord.createWithTerminations({ terminations: validTerminations })).rejects.toThrow(
        ConflictException,
      );
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('allows compatible types (CONSOLE_PORT to CONSOLE_SERVER_PORT)', async () => {
      const consoleTerminations = [
        { cableSide: CableSide.A, terminationType: CableTerminationType.CONSOLE_PORT, terminationId: 'cp-1' },
        { cableSide: CableSide.B, terminationType: CableTerminationType.CONSOLE_SERVER_PORT, terminationId: 'csp-1' },
      ];
      const created = {
        id: 'cable-2',
        type: null,
        status: 'CONNECTED',
        label: null,
        color: null,
        length: null,
        lengthUnit: null,
        description: null,
        cableDetails: null,
        terminations: consoleTerminations,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      mockDelegate.create.mockResolvedValue(created);

      const result = await CableRecord.createWithTerminations({ terminations: consoleTerminations });
      expect(result.data.id).toBe('cable-2');
    });

    it('rejects missing A or B termination', async () => {
      const onlyASide = [
        { cableSide: CableSide.A, terminationType: CableTerminationType.INTERFACE, terminationId: 'if-1' },
      ];

      await expect(CableRecord.createWithTerminations({ terminations: onlyASide })).rejects.toThrow(
        'Cable must have exactly one A-side and one B-side termination',
      );
    });
  });

  describe('updateById', () => {
    it('updates a cable', async () => {
      mockDelegate.findFirst.mockResolvedValue({
        id: 'cable-1',
        type: null,
        status: 'CONNECTED',
        label: null,
        color: null,
        length: null,
        lengthUnit: null,
        description: null,
        cableDetails: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const updated = {
        id: 'cable-1',
        type: CableType.CAT6A,
        status: CableStatus.CONNECTED,
        label: null,
        color: null,
        length: null,
        lengthUnit: null,
        description: null,
        cableDetails: null,
        terminations: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      mockDelegate.update.mockResolvedValue(updated);

      const result = await CableRecord.updateById('cable-1', { type: CableType.CAT6A });
      expect(result.data.id).toBe('cable-1');
    });
  });

  describe('permission gating', () => {
    it('rejects updateById for a caller holding only dcim:update (no dcim:read)', async () => {
      ActiveRecordRegistry.configureForTest({ cable: mockDelegate, ...portDelegates }, () => ({
        organizationId: 'org-1',
        permissions: new Set(['dcim:update']),
      }));

      await expect(CableRecord.updateById('cable-1', { type: CableType.CAT6A })).rejects.toThrow(ForbiddenException);
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('rejects deleteById for a caller holding only dcim:delete (no dcim:read)', async () => {
      ActiveRecordRegistry.configureForTest({ cable: mockDelegate, ...portDelegates }, () => ({
        organizationId: 'org-1',
        permissions: new Set(['dcim:delete']),
      }));

      await expect(CableRecord.deleteById('cable-1')).rejects.toThrow(ForbiddenException);
      expect(mockDelegate.delete).not.toHaveBeenCalled();
    });
  });

  describe('CablePresenter.toResponse', () => {
    const noEnds = { a: null, b: null, terminationCount: 0, typeMismatch: false };
    const row = (length: number | null) =>
      CableRecord.build({
        id: 'cable-1',
        type: null,
        status: CableStatus.CONNECTED,
        label: null,
        color: null,
        length,
        lengthUnit: length === null ? null : CableLengthUnit.METERS,
        description: null,
        cableDetails: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

    it('converts length to number', () => {
      const response = CablePresenter.toResponse(row(10.5), noEnds, []);
      expect(response.length).toBe(10.5);
      expect(typeof response.length).toBe('number');
    });

    it('returns null for null length', () => {
      expect(CablePresenter.toResponse(row(null), noEnds, []).length).toBeNull();
    });

    it('projects each end without the interface type or organization', () => {
      const end = {
        port: { id: 'if-1', name: 'eth0', type: CableTerminationType.INTERFACE },
        interfaceType: InterfaceType.ETHERNET_1G,
        device: { id: 'd-1', name: 'gpu-01', role: null },
        circuit: null,
        organization: { id: 'org-1', name: 'Org' },
        zone: { id: 'z-1', name: 'Lab' },
        rack: null,
      };
      const response = CablePresenter.toResponse(
        row(null),
        { a: end, b: null, terminationCount: 1, typeMismatch: false },
        [],
      );
      expect(response.aTermination).toEqual({
        port: end.port,
        device: end.device,
        circuit: null,
        rack: null,
        zone: end.zone,
      });
      expect(response.bTermination).toBeNull();
      expect(response.terminationCount).toBe(1);
    });
  });

  describe('setTermination', () => {
    const cableRow = {
      id: 'cable-1',
      type: null,
      status: CableStatus.CONNECTED,
      label: null,
      color: null,
      length: null,
      lengthUnit: null,
      description: null,
      cableDetails: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const aEnd = { cableSide: CableSide.A, terminationType: CableTerminationType.INTERFACE, terminationId: 'if-1' };
    const port = { terminationType: CableTerminationType.INTERFACE, terminationId: 'if-2' };

    beforeEach(() => {
      mockDelegate.findFirst.mockResolvedValue(cableRow);
      portDelegates.cableTermination.findMany.mockResolvedValue([aEnd]);
      portDelegates.interface.findMany.mockImplementation(({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(where.id.in.map((id) => ({ id }))),
      );
      portDelegates.cableTermination.create.mockResolvedValue({});
    });

    it('lands the empty side on a free compatible port', async () => {
      await CableRecord.setTermination('cable-1', CableSide.B, port, 'org-1');
      expect(portDelegates.cableTermination.create).toHaveBeenCalledWith({
        data: { cableId: 'cable-1', cableSide: CableSide.B, ...port },
      });
    });

    it('rejects a side that is already connected', async () => {
      await expect(CableRecord.setTermination('cable-1', CableSide.A, port, 'org-1')).rejects.toThrow(
        ConflictException,
      );
    });

    it('rejects a port that already hosts a cable end', async () => {
      portDelegates.cableTermination.findFirst.mockResolvedValue(port);
      await expect(CableRecord.setTermination('cable-1', CableSide.B, port, 'org-1')).rejects.toThrow(
        ConflictException,
      );
    });

    it('rejects a port type that cannot connect to the other end', async () => {
      await expect(
        CableRecord.setTermination(
          'cable-1',
          CableSide.B,
          { terminationType: CableTerminationType.POWER_OUTLET, terminationId: 'po-1' },
          'org-1',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects a circuit side that ends on a provider network', async () => {
      portDelegates.circuitTermination.findMany.mockResolvedValue([
        { id: 'ct-1', termSide: 'A', circuit: { id: 'cir-1', cid: 'CID-100' } },
      ]);
      portDelegates.circuitTermination.findFirst.mockResolvedValue({ id: 'ct-1' });

      await expect(
        CableRecord.setTermination(
          'cable-1',
          CableSide.B,
          { terminationType: CableTerminationType.CIRCUIT_TERMINATION, terminationId: 'ct-1' },
          'org-1',
        ),
      ).rejects.toThrow('Circuit terminations attached to a provider network may not be cabled');
      expect(portDelegates.cableTermination.create).not.toHaveBeenCalled();
    });

    it('returns NotFound for a cable on another tenant', async () => {
      portDelegates.interface.findMany.mockResolvedValue([]);
      await expect(CableRecord.setTermination('cable-1', CableSide.B, port, 'caller-org')).rejects.toThrow(
        NotFoundException,
      );
      expect(portDelegates.cableTermination.create).not.toHaveBeenCalled();
    });
  });

  describe('createWithTerminations with supplier scope', () => {
    it('rejects when any termination points to a port outside the supplier org', async () => {
      portDelegates.interface.findMany.mockResolvedValue([{ id: 'if-1' }]);

      await expect(
        CableRecord.createWithTerminations({ terminations: validTerminations }, 'supplier-1'),
      ).rejects.toThrow(ForbiddenException);

      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('creates when all terminations belong to the supplier', async () => {
      portDelegates.interface.findMany.mockResolvedValue([{ id: 'if-1' }, { id: 'if-2' }]);
      mockDelegate.create.mockResolvedValue({
        id: 'cable-1',
        type: null,
        status: CableStatus.CONNECTED,
        label: null,
        color: null,
        length: null,
        lengthUnit: null,
        description: null,
        cableDetails: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const result = await CableRecord.createWithTerminations({ terminations: validTerminations }, 'supplier-1');

      expect(result.data.id).toBe('cable-1');
      expect(portDelegates.interface.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['if-1', 'if-2'] }, device: { supplierId: 'supplier-1' } },
        select: { id: true, name: true, device: { select: { id: true, name: true, role: true, zoneId: true } } },
      });
    });
  });

  describe('findByIdOrThrow with supplier scope', () => {
    it('returns NotFound when the cable has a foreign termination', async () => {
      mockDelegate.findFirst.mockResolvedValue({
        id: 'cable-foreign',
        type: null,
        status: 'CONNECTED',
        label: null,
        color: null,
        length: null,
        lengthUnit: null,
        description: null,
        cableDetails: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      portDelegates.cableTermination.findMany.mockResolvedValue([
        { terminationType: CableTerminationType.INTERFACE, terminationId: 'if-foreign' },
        { terminationType: CableTerminationType.INTERFACE, terminationId: 'if-other-foreign' },
      ]);
      portDelegates.interface.findMany.mockResolvedValue([]);

      await expect(CableRecord.findByIdOrThrow('cable-foreign', 'caller-org')).rejects.toThrow(NotFoundException);
    });

    it('returns the cable when every termination is owned by the supplier', async () => {
      mockDelegate.findFirst.mockResolvedValue({
        id: 'cable-1',
        type: null,
        status: 'CONNECTED',
        label: null,
        color: null,
        length: null,
        lengthUnit: null,
        description: null,
        cableDetails: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      portDelegates.cableTermination.findMany.mockResolvedValue([
        { terminationType: CableTerminationType.INTERFACE, terminationId: 'if-1' },
        { terminationType: CableTerminationType.INTERFACE, terminationId: 'if-2' },
      ]);
      portDelegates.interface.findMany.mockResolvedValue([{ id: 'if-1' }, { id: 'if-2' }]);

      const result = await CableRecord.findByIdOrThrow('cable-1', 'caller-org');
      expect(result.data.id).toBe('cable-1');
    });

    describe('with one end on the supplier and the other no longer on its port', () => {
      const cableRow = {
        id: 'cable-1',
        type: null,
        status: 'CONNECTED',
        label: null,
        color: null,
        length: null,
        lengthUnit: null,
        description: null,
        cableDetails: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const portsWhere = (existing: string[]) => (args: { where: { id: { in: string[] }; device?: unknown } }) =>
        Promise.resolve(
          args.where.device
            ? [{ id: 'if-1' }]
            : args.where.id.in.filter((id) => existing.includes(id)).map((id) => ({ id })),
        );

      beforeEach(() => {
        mockDelegate.findFirst.mockResolvedValue(cableRow);
        portDelegates.cableTermination.findMany.mockResolvedValue([
          { terminationType: CableTerminationType.INTERFACE, terminationId: 'if-1' },
          { terminationType: CableTerminationType.INTERFACE, terminationId: 'if-deleted' },
        ]);
      });

      it('returns the cable when the far port was deleted', async () => {
        portDelegates.interface.findMany.mockImplementation(portsWhere(['if-1']));

        const result = await CableRecord.findByIdOrThrow('cable-1', 'caller-org');

        expect(result.data.id).toBe('cable-1');
      });

      it('returns NotFound when the far port still exists on another supplier', async () => {
        portDelegates.interface.findMany.mockImplementation(portsWhere(['if-1', 'if-deleted']));

        await expect(CableRecord.findByIdOrThrow('cable-1', 'caller-org')).rejects.toThrow(NotFoundException);
      });
    });
  });

  describe('trace', () => {
    it('returns 404 when the start port is not visible to the supplier', async () => {
      portDelegates.$queryRaw.mockResolvedValueOnce([]);

      await expect(CableRecord.trace({ type: CableTerminationType.INTERFACE, id: 'if-1' }, 'org-1')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('rejects a caller without dcim:read', async () => {
      ActiveRecordRegistry.configureForTest({ cable: mockDelegate, ...portDelegates }, () => ({
        organizationId: 'org-1',
        permissions: new Set(['dcim:update']),
      }));

      await expect(CableRecord.trace({ type: CableTerminationType.INTERFACE, id: 'if-1' })).rejects.toThrow(
        ForbiddenException,
      );
      expect(portDelegates.$queryRaw).not.toHaveBeenCalled();
    });
  });

  describe('listPaginated with supplier scope', () => {
    const row = (id: string) => ({
      id,
      type: null,
      status: CableStatus.CONNECTED,
      label: null,
      color: null,
      length: null,
      lengthUnit: null,
      description: null,
      cableDetails: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    it('wraps the SQL page rows in page order and reports the SQL total', async () => {
      portDelegates.$queryRaw.mockResolvedValueOnce([row('c-3'), row('c-1')]).mockResolvedValueOnce([{ count: 31707 }]);

      const result = await CableRecord.listPaginated({ page: 2, pageSize: 2 }, 'org-1');

      expect(result.data.map((c) => c.data.id)).toEqual(['c-3', 'c-1']);
      expect(result.meta).toEqual({ page: 2, pageSize: 2, totalItems: 31707, totalPages: 15854 });
      expect(mockDelegate.findMany).not.toHaveBeenCalled();
    });
  });

  describe('deleteById', () => {
    it('drops the cable tag assignments in the same transaction as the cable', async () => {
      const tx = { tagAssignment: { deleteMany: vi.fn() }, cable: mockDelegate };
      ActiveRecordRegistry.configureForTest(
        {
          cable: mockDelegate,
          ...portDelegates,
          $transaction: vi.fn((callback: (client: typeof tx) => Promise<void>) => callback(tx)),
        },
        () => ({ organizationId: 'org-1', permissions: new Set(['dcim:read', 'dcim:delete']) }),
      );
      mockDelegate.findFirst.mockResolvedValue({
        id: 'cable-1',
        type: null,
        status: 'CONNECTED',
        label: null,
        color: null,
        length: null,
        lengthUnit: null,
        description: null,
        cableDetails: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      await CableRecord.deleteById('cable-1');

      expect(tx.tagAssignment.deleteMany).toHaveBeenCalledWith({
        where: { objectType: TagObjectType.CABLE, objectId: 'cable-1' },
      });
      expect(mockDelegate.delete).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'cable-1' } }));
    });
  });

  describe('deleteById with supplier scope', () => {
    it('refuses to delete a cable whose terminations are on another tenant', async () => {
      mockDelegate.findFirst.mockResolvedValue({
        id: 'cable-foreign',
        type: null,
        status: 'CONNECTED',
        label: null,
        color: null,
        length: null,
        lengthUnit: null,
        description: null,
        cableDetails: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      portDelegates.cableTermination.findMany.mockResolvedValue([
        { terminationType: CableTerminationType.INTERFACE, terminationId: 'if-foreign' },
      ]);
      portDelegates.interface.findMany.mockResolvedValue([]);

      await expect(CableRecord.deleteById('cable-foreign', 'caller-org')).rejects.toThrow(NotFoundException);
      expect(mockDelegate.delete).not.toHaveBeenCalled();
    });
  });

  describe('cable soft delete', () => {
    const cableRow = {
      id: 'cable-1',
      type: null,
      status: CableStatus.CONNECTED,
      label: null,
      color: null,
      length: null,
      lengthUnit: null,
      description: null,
      cableDetails: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const port = { terminationType: CableTerminationType.INTERFACE, terminationId: 'if-2' };

    beforeEach(() => {
      mockDelegate.findFirst.mockResolvedValue(cableRow);
      mockDelegate.create.mockResolvedValue(cableRow);
      portDelegates.interface.findMany.mockImplementation(({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(where.id.in.map((id) => ({ id }))),
      );
      portDelegates.cableTermination.findMany.mockResolvedValue([
        { cableSide: CableSide.A, terminationType: CableTerminationType.INTERFACE, terminationId: 'if-1' },
      ]);
    });

    it('reads a soft-deleted cable as not found', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);

      await expect(CableRecord.findByIdOrThrow('cable-1')).rejects.toThrow(NotFoundException);
      expect(mockDelegate.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'cable-1', deletedAt: null });
    });

    it('takes the per-end advisory locks before writing a new cable', async () => {
      await CableRecord.createWithTerminations({ terminations: validTerminations }, 'org-1');

      const locks = portDelegates.$executeRaw.mock.calls.filter(([sql]) =>
        sql.join('').includes('pg_advisory_xact_lock'),
      );
      expect(locks.map((call) => call[1])).toEqual([
        'cable_termination:INTERFACE:if-1',
        'cable_termination:INTERFACE:if-2',
      ]);
      expect(portDelegates.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        mockDelegate.create.mock.invocationCallOrder[0],
      );
    });

    it('counts only live cables as holding a port, so one held by a soft-deleted cable is free', async () => {
      await CableRecord.createWithTerminations({ terminations: validTerminations }, 'org-1');

      expect(portDelegates.cableTermination.findFirst.mock.calls[0][0].where).toMatchObject({
        cable: { deletedAt: null },
      });
    });

    it('answers an owned end that went dead before the locked re-check with 404, writing nothing', async () => {
      deadEnds = 1;

      await expect(CableRecord.createWithTerminations({ terminations: validTerminations }, 'org-1')).rejects.toThrow(
        new NotFoundException('One or more termination ports were not found'),
      );
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('keeps a foreign port a 403 ahead of the live check', async () => {
      portDelegates.interface.findMany.mockResolvedValue([{ id: 'if-1' }]);

      await expect(CableRecord.createWithTerminations({ terminations: validTerminations }, 'org-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(portDelegates.$executeRaw).not.toHaveBeenCalled();
    });

    it('answers a lost lock race on create with a 409 asking the caller to retry', async () => {
      mockDelegate.create.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('timeout', { code: 'P2028', clientVersion: 'test' }),
      );

      await expect(CableRecord.createWithTerminations({ terminations: validTerminations }, 'org-1')).rejects.toThrow(
        new ConflictException('The cable write conflicted with a concurrent change; please retry'),
      );
    });

    it('answers a cable soft-deleted before the locked re-read with 404 and writes nothing', async () => {
      cableLive = false;

      await expect(CableRecord.setTermination('cable-1', CableSide.B, port, 'org-1')).rejects.toThrow(
        new NotFoundException('Cable not found'),
      );
      expect(portDelegates.cableTermination.create).not.toHaveBeenCalled();
    });

    it('answers an owned port that went dead before the locked re-check with 404 and writes nothing', async () => {
      deadEnds = 1;

      await expect(CableRecord.setTermination('cable-1', CableSide.B, port, 'org-1')).rejects.toThrow(
        new NotFoundException('One or more termination ports were not found'),
      );
      expect(portDelegates.cableTermination.create).not.toHaveBeenCalled();
    });
  });
});
