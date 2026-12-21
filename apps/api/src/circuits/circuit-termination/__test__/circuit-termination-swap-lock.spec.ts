// Proves the hub A/Z swap serializes on the parent circuit row, then locks only the live sides: a circuit
// gone by then is a 404, and a side soft deleted meanwhile is a 409 rather than a side brought back.
import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { CircuitTerminationSide } from '@repo/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CircuitTerminationRecord } from '../circuit-termination.record';

describe('CircuitTerminationRecord.swapSides parent-circuit lock', () => {
  const base = {
    portSpeed: null,
    upstreamSpeed: null,
    xconnectId: null,
    description: null,
    circuitId: 'circuit-1',
    zoneId: null,
    providerNetworkId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
  };
  const a = { ...base, id: 'ct-a', termSide: CircuitTerminationSide.A };
  const z = { ...base, id: 'ct-z', termSide: CircuitTerminationSide.Z };

  const circuitTermination = {
    findMany: vi.fn(),
    delete: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
  };
  const circuit = { findUnique: vi.fn() };
  const mockQueryRaw = vi.fn();
  const mockTransaction = vi.fn();
  let liveSides: { id: string; termSide: CircuitTerminationSide }[];
  const sqlOf = (call: unknown[]) => (call[0] as TemplateStringsArray).join('?');

  beforeEach(() => {
    vi.clearAllMocks();
    mockTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ $queryRaw: mockQueryRaw, circuitTermination }),
    );
    ActiveRecordRegistry.configureForTest({ circuitTermination, circuit, $transaction: mockTransaction }, () => ({
      organizationId: 'org-1',
      permissions: new Set(['network:read', 'network:update']),
    }));
    circuit.findUnique.mockResolvedValue({ id: 'circuit-1' });
    liveSides = [a, z];
    mockQueryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join('?').includes('"CircuitTermination"') ? liveSides : [{ id: 'circuit-1' }],
    );
  });

  it('locks the parent circuit row before reading the sides a rival swap would also read', async () => {
    await CircuitTerminationRecord.swapSides('circuit-1');

    const [, ...values] = mockQueryRaw.mock.calls[0];
    expect(sqlOf(mockQueryRaw.mock.calls[0])).toMatch(/SELECT id FROM "Circuit" WHERE id = \?\s+FOR UPDATE/);
    expect(values).toEqual(['circuit-1']);
    expect(sqlOf(mockQueryRaw.mock.calls[1])).toContain('"CircuitTermination"');
  });

  it('keeps the tenant reachability check ahead of the lock so a foreign circuit is never locked', async () => {
    circuit.findUnique.mockResolvedValue(null);

    await expect(CircuitTerminationRecord.swapSides('foreign-circuit')).rejects.toThrow(NotFoundException);

    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockQueryRaw).not.toHaveBeenCalled();
  });

  it('answers 404 when the lock finds no circuit, leaving every termination row untouched', async () => {
    mockQueryRaw.mockResolvedValue([]);

    await expect(CircuitTerminationRecord.swapSides('circuit-1')).rejects.toThrow(NotFoundException);

    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    expect(circuitTermination.update).not.toHaveBeenCalled();
  });

  it('answers 409 and parks nothing when a side was soft deleted while the lock waited', async () => {
    liveSides = [a];

    await expect(CircuitTerminationRecord.swapSides('circuit-1')).rejects.toThrow(ConflictException);

    expect(circuitTermination.update).not.toHaveBeenCalled();
  });

  it('locks only live sides and swaps by updates, never a delete or create', async () => {
    await CircuitTerminationRecord.swapSides('circuit-1');

    const [, ...values] = mockQueryRaw.mock.calls[1];
    expect(sqlOf(mockQueryRaw.mock.calls[1])).toMatch(
      /FROM "CircuitTermination" WHERE "circuitId" = \? AND "deletedAt" IS NULL\s+ORDER BY id FOR UPDATE/,
    );
    expect(values).toEqual(['circuit-1']);
    expect(circuitTermination.findMany).not.toHaveBeenCalled();
    expect(circuitTermination.update).toHaveBeenCalledTimes(3);
    expect(circuitTermination.delete).not.toHaveBeenCalled();
    expect(circuitTermination.create).not.toHaveBeenCalled();
  });
});
