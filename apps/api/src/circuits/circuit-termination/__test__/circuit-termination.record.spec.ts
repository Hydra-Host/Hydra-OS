import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { CircuitTerminationSide, Prisma } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CircuitTerminationRecord } from '../circuit-termination.record';

describe('CircuitTerminationRecord', () => {
  const mockDelegate = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  };
  const mockCircuitDelegate = { findUnique: vi.fn() };
  const mockZoneDelegate = { findUnique: vi.fn() };
  const mockProviderNetworkDelegate = { findUnique: vi.fn() };
  const mockTransaction = vi.fn();
  const mockQueryRaw = vi.fn();
  const mockExecuteRaw = vi.fn();

  const orgId = 'org-1';

  const termination = {
    id: 'ct-1',
    termSide: CircuitTerminationSide.A,
    portSpeed: 1_000_000,
    upstreamSpeed: null,
    xconnectId: null,
    description: null,
    circuitId: 'circuit-1',
    zoneId: null,
    zone: null,
    providerNetworkId: null,
    providerNetwork: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
  };

  const mockCableTerminationDelegate = { findFirst: vi.fn() };

  beforeEach(() => {
    vi.resetAllMocks();
    ActiveRecordRegistry.configureForTest(
      {
        circuitTermination: mockDelegate,
        circuit: mockCircuitDelegate,
        zone: mockZoneDelegate,
        providerNetwork: mockProviderNetworkDelegate,
        cableTermination: mockCableTerminationDelegate,
        $transaction: mockTransaction,
      },
      () => ({
        organizationId: orgId,
        permissions: new Set(['network:read', 'network:create', 'network:update', 'network:delete']),
      }),
    );
    mockTransaction.mockImplementation((fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        circuitTermination: mockDelegate,
        cableTermination: mockCableTerminationDelegate,
        $queryRaw: mockQueryRaw,
        $executeRaw: mockExecuteRaw,
      }),
    );
  });

  afterEach(() => vi.resetAllMocks());

  describe('findInCircuitOrThrow', () => {
    it('scopes the lookup to the path circuit and the caller tenant', async () => {
      mockDelegate.findFirst.mockResolvedValue(termination);

      await CircuitTerminationRecord.findInCircuitOrThrow('circuit-1', 'ct-1');

      expect(mockDelegate.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'ct-1', circuitId: 'circuit-1', circuit: { organizationId: orgId }, deletedAt: null } }),
      );
    });

    it('throws NotFoundException for a termination of a sibling circuit', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await expect(CircuitTerminationRecord.findInCircuitOrThrow('circuit-2', 'ct-1')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('createInCircuit', () => {
    it('creates under the path circuit with zone and region included', async () => {
      mockCircuitDelegate.findUnique.mockResolvedValue({ id: 'circuit-1' });
      mockZoneDelegate.findUnique.mockResolvedValue({ id: 'zone-1' });
      mockDelegate.create.mockResolvedValue({
        ...termination,
        zoneId: 'zone-1',
        zone: { id: 'zone-1', name: 'AMS1', region: { id: 'r-1', name: 'Europe' } },
      });

      const result = await CircuitTerminationRecord.createInCircuit('circuit-1', {
        termSide: CircuitTerminationSide.A,
        zoneId: 'zone-1',
      });

      expect(mockDelegate.create.mock.calls[0][0].data).toMatchObject({
        circuitId: 'circuit-1',
        termSide: CircuitTerminationSide.A,
        zoneId: 'zone-1',
        providerNetworkId: null,
      });
      expect(result.data.zone?.region?.name).toBe('Europe');
    });

    it('rejects a circuit owned by another tenant', async () => {
      mockCircuitDelegate.findUnique.mockResolvedValue(null);

      await expect(
        CircuitTerminationRecord.createInCircuit('foreign-circuit', { termSide: CircuitTerminationSide.A }),
      ).rejects.toThrow(NotFoundException);
      expect(mockCircuitDelegate.findUnique).toHaveBeenCalledWith({
        where: { id: 'foreign-circuit', organizationId: orgId },
        select: { id: true },
      });
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('rejects a foreign-org or soft-deleted zone', async () => {
      mockCircuitDelegate.findUnique.mockResolvedValue({ id: 'circuit-1' });
      mockZoneDelegate.findUnique.mockResolvedValue(null);

      await expect(
        CircuitTerminationRecord.createInCircuit('circuit-1', {
          termSide: CircuitTerminationSide.A,
          zoneId: 'foreign-zone',
        }),
      ).rejects.toThrow(NotFoundException);
      expect(mockZoneDelegate.findUnique).toHaveBeenCalledWith({
        where: { id: 'foreign-zone', organizationId: orgId, deletedAt: null },
        select: { id: true },
      });
    });

    it('rejects a side that ends in a zone and on a provider network at once', async () => {
      mockCircuitDelegate.findUnique.mockResolvedValue({ id: 'circuit-1' });

      await expect(
        CircuitTerminationRecord.createInCircuit('circuit-1', {
          termSide: CircuitTerminationSide.Z,
          zoneId: 'zone-1',
          providerNetworkId: 'pn-1',
        }),
      ).rejects.toThrow(BadRequestException);
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('rejects an unknown provider network', async () => {
      mockCircuitDelegate.findUnique.mockResolvedValue({ id: 'circuit-1' });
      mockProviderNetworkDelegate.findUnique.mockResolvedValue(null);

      await expect(
        CircuitTerminationRecord.createInCircuit('circuit-1', {
          termSide: CircuitTerminationSide.Z,
          providerNetworkId: 'missing',
        }),
      ).rejects.toThrow(NotFoundException);
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('maps a duplicate side to 409', async () => {
      mockCircuitDelegate.findUnique.mockResolvedValue({ id: 'circuit-1' });
      mockDelegate.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' }),
      );

      await expect(
        CircuitTerminationRecord.createInCircuit('circuit-1', { termSide: CircuitTerminationSide.A }),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('updateInCircuit', () => {
    it('keeps the stored endpoint when the body leaves it out and pins the write to the tenant', async () => {
      mockDelegate.findFirst.mockResolvedValue({ ...termination, providerNetworkId: 'pn-1' });
      mockProviderNetworkDelegate.findUnique.mockResolvedValue({ id: 'pn-1' });
      mockDelegate.update.mockResolvedValue({ ...termination, portSpeed: 10_000_000, providerNetworkId: 'pn-1' });

      await CircuitTerminationRecord.updateInCircuit('circuit-1', 'ct-1', { portSpeed: 10_000_000 });

      const args = mockDelegate.update.mock.calls[0][0];
      expect(args.where).toMatchObject({ id: 'ct-1', circuit: { organizationId: orgId } });
      expect(args.data).toMatchObject({ portSpeed: 10_000_000, zoneId: null, providerNetworkId: 'pn-1' });
    });

    it('rejects a zone added to a side that already ends on a provider network', async () => {
      mockDelegate.findFirst.mockResolvedValue({ ...termination, providerNetworkId: 'pn-1' });

      await expect(CircuitTerminationRecord.updateInCircuit('circuit-1', 'ct-1', { zoneId: 'zone-1' })).rejects.toThrow(
        BadRequestException,
      );
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('moves a side from a provider network to a zone when the body clears the network', async () => {
      mockDelegate.findFirst.mockResolvedValue({ ...termination, providerNetworkId: 'pn-1' });
      mockZoneDelegate.findUnique.mockResolvedValue({ id: 'zone-1' });
      mockDelegate.update.mockResolvedValue({ ...termination, zoneId: 'zone-1' });

      await CircuitTerminationRecord.updateInCircuit('circuit-1', 'ct-1', {
        zoneId: 'zone-1',
        providerNetworkId: null,
      });

      expect(mockDelegate.update.mock.calls[0][0].data).toMatchObject({ zoneId: 'zone-1', providerNetworkId: null });
    });

    it('refuses to move a cabled side onto a provider network', async () => {
      mockDelegate.findFirst.mockResolvedValue({ ...termination, zoneId: 'zone-1' });
      mockProviderNetworkDelegate.findUnique.mockResolvedValue({ id: 'pn-1' });
      mockCableTerminationDelegate.findFirst.mockResolvedValue({ id: 'end-1' });

      await expect(
        CircuitTerminationRecord.updateInCircuit('circuit-1', 'ct-1', { zoneId: null, providerNetworkId: 'pn-1' }),
      ).rejects.toThrow(BadRequestException);
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the termination belongs to another circuit', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await expect(CircuitTerminationRecord.updateInCircuit('circuit-2', 'ct-1', { portSpeed: 1 })).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('deleteInCircuit', () => {
    it('pins the delete to the parent-circuit tenant filter', async () => {
      mockDelegate.findFirst.mockResolvedValue(termination);
      mockDelegate.update.mockResolvedValue({ ...termination, deletedAt: new Date() });
      mockCableTerminationDelegate.findFirst.mockResolvedValue(null);

      await CircuitTerminationRecord.deleteInCircuit('circuit-1', 'ct-1');

      expect(mockDelegate.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'ct-1', circuit: { organizationId: orgId } },
          data: { deletedAt: expect.any(Date) },
        }),
      );
      expect(mockDelegate.delete).not.toHaveBeenCalled();
    });

    it('soft deletes under the cable end lock, taken before the cable check', async () => {
      mockDelegate.findFirst.mockResolvedValue(termination);
      mockDelegate.update.mockResolvedValue({ ...termination, deletedAt: new Date() });
      mockCableTerminationDelegate.findFirst.mockResolvedValue(null);

      await CircuitTerminationRecord.deleteInCircuit('circuit-1', 'ct-1');

      expect(mockExecuteRaw.mock.calls[0]?.[1]).toBe('cable_termination:CIRCUIT_TERMINATION:ct-1');
      expect(mockExecuteRaw.mock.invocationCallOrder[0]).toBeLessThan(
        mockCableTerminationDelegate.findFirst.mock.invocationCallOrder[0]!,
      );
    });

    it('answers a soft delete that lost a lock race with a 409 asking the caller to retry', async () => {
      mockDelegate.findFirst.mockResolvedValue(termination);
      mockCableTerminationDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.update.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('timeout', { code: 'P2028', clientVersion: 'test' }),
      );

      await expect(CircuitTerminationRecord.deleteInCircuit('circuit-1', 'ct-1')).rejects.toThrow(
        new ConflictException('The cable write conflicted with a concurrent change; please retry'),
      );
    });

    it('refuses to delete a side with a cable attached', async () => {
      mockDelegate.findFirst.mockResolvedValue(termination);
      mockCableTerminationDelegate.findFirst.mockResolvedValue({ id: 'end-1' });

      await expect(CircuitTerminationRecord.deleteInCircuit('circuit-1', 'ct-1')).rejects.toThrow(ConflictException);
      expect(mockCableTerminationDelegate.findFirst).toHaveBeenCalledWith({
        where: { terminationType: 'CIRCUIT_TERMINATION', terminationId: { in: ['ct-1'] }, cable: { deletedAt: null } },
        select: { id: true },
      });
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('throws NotFoundException for a foreign-tenant termination', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await expect(CircuitTerminationRecord.deleteInCircuit('circuit-1', 'ct-1')).rejects.toThrow(NotFoundException);
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });
  });

  describe('swapSides', () => {
    // The circuit lock answers the circuit row, the side lock the live sides it returns.
    const lockSides = (sides: { id: string; termSide: CircuitTerminationSide }[]) =>
      mockQueryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
        strings.join('?').includes('"CircuitTermination"') ? sides : [{ id: 'circuit-1' }],
      );

    it('swaps both sides and keeps each termination id', async () => {
      mockCircuitDelegate.findUnique.mockResolvedValue({ id: 'circuit-1' });
      lockSides([
        { id: 'ct-1', termSide: CircuitTerminationSide.A },
        { id: 'ct-2', termSide: CircuitTerminationSide.Z },
      ]);

      await CircuitTerminationRecord.swapSides('circuit-1');

      expect(mockQueryRaw).toHaveBeenCalledTimes(2);
      expect(mockDelegate.findMany).not.toHaveBeenCalled();
      expect(mockDelegate.update.mock.calls.map(([args]) => args)).toEqual([
        { where: { id: 'ct-2' }, data: { deletedAt: expect.any(Date) } },
        { where: { id: 'ct-1' }, data: { termSide: CircuitTerminationSide.Z } },
        { where: { id: 'ct-2' }, data: { termSide: CircuitTerminationSide.A, deletedAt: null } },
      ]);
      expect(mockDelegate.delete).not.toHaveBeenCalled();
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('rejects a circuit with only one termination with 409 and leaves it untouched', async () => {
      mockCircuitDelegate.findUnique.mockResolvedValue({ id: 'circuit-1' });
      lockSides([{ id: 'ct-1', termSide: CircuitTerminationSide.A }]);

      await expect(CircuitTerminationRecord.swapSides('circuit-1')).rejects.toThrow(ConflictException);
      expect(mockDelegate.update).not.toHaveBeenCalled();
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('rejects a circuit with no terminations with 409', async () => {
      mockCircuitDelegate.findUnique.mockResolvedValue({ id: 'circuit-1' });
      lockSides([]);

      await expect(CircuitTerminationRecord.swapSides('circuit-1')).rejects.toThrow(ConflictException);
    });

    it('rejects a circuit owned by another tenant before touching any row', async () => {
      mockCircuitDelegate.findUnique.mockResolvedValue(null);

      await expect(CircuitTerminationRecord.swapSides('foreign-circuit')).rejects.toThrow(NotFoundException);
      expect(mockTransaction).not.toHaveBeenCalled();
    });
  });
});
