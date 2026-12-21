// Proves the termination list and get-by-id reads: pagination, each filter pill, search and the
// caller-org pin through the parent circuit, against a mocked Prisma delegate.
import { NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { CircuitTerminationSide } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CircuitTerminationRecord } from '../circuit-termination.record';

const orgId = 'org-1';
const tenantPin = { circuit: { organizationId: orgId }, deletedAt: null };

const row = {
  id: 'ct-1',
  termSide: CircuitTerminationSide.A,
  portSpeed: 1_000_000,
  upstreamSpeed: null,
  xconnectId: 'XC-9',
  description: null,
  circuitId: 'circuit-1',
  zoneId: 'zone-1',
  zone: { id: 'zone-1', name: 'AMS1', region: null },
  providerNetworkId: null,
  providerNetwork: null,
  circuit: { id: 'circuit-1', cid: 'CKT-1', provider: { id: 'p-1', name: 'Cogent' } },
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
  deletedAt: null,
};

describe('CircuitTerminationRecord list reads', () => {
  const delegate = { findMany: vi.fn(), findFirst: vi.fn(), count: vi.fn() };

  beforeEach(() => {
    vi.resetAllMocks();
    ActiveRecordRegistry.configureForTest({ circuitTermination: delegate }, () => ({
      organizationId: orgId,
      permissions: new Set(['network:read']),
    }));
    delegate.findMany.mockResolvedValue([row]);
    delegate.count.mockResolvedValue(1);
  });

  afterEach(() => vi.resetAllMocks());

  const whereOf = () => delegate.findMany.mock.calls[0][0].where;

  it('pins the list to the caller org circuits, orders by circuit then side and returns each circuit', async () => {
    const result = await CircuitTerminationRecord.listPaginated({ page: 1 });

    expect(delegate.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: tenantPin,
        orderBy: [{ circuit: { cid: 'asc' } }, { termSide: 'asc' }, { id: 'asc' }],
        skip: 0,
        take: 50,
      }),
    );
    expect(delegate.count).toHaveBeenCalledWith({ where: tenantPin });
    expect(result.data[0].circuit).toEqual({ id: 'circuit-1', cid: 'CKT-1', provider: { id: 'p-1', name: 'Cogent' } });
    expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
  });

  it('pages with skip and take', async () => {
    delegate.count.mockResolvedValue(25);

    const result = await CircuitTerminationRecord.listPaginated({ page: 2, pageSize: 10 });

    expect(delegate.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 10, take: 10 }));
    expect(result.meta).toEqual({ page: 2, pageSize: 10, totalItems: 25, totalPages: 3 });
  });

  it.each([
    ['circuit:eq:CKT-1', { circuit: { cid: { equals: 'CKT-1', mode: 'insensitive' } } }],
    ['side:eq:Z', { termSide: 'Z' }],
    ['zone:eq:AMS1', { zone: { name: { equals: 'AMS1', mode: 'insensitive' } } }],
    ['provider:eq:Cogent', { circuit: { provider: { name: { equals: 'Cogent', mode: 'insensitive' } } } }],
    ['providerNetwork:eq:MPLS', { providerNetwork: { name: { equals: 'MPLS', mode: 'insensitive' } } }],
  ])('narrows by the %s pill inside the tenant pin', async (filters, condition) => {
    await CircuitTerminationRecord.listPaginated({ page: 1, filters });

    expect(whereOf()).toEqual({ ...tenantPin, AND: [condition] });
  });

  it('drops a side pill that is neither A nor Z', async () => {
    await CircuitTerminationRecord.listPaginated({ page: 1, filters: 'side:eq:X' });

    expect(whereOf()).toEqual(tenantPin);
  });

  it('searches the Xconnect ID and description', async () => {
    await CircuitTerminationRecord.listPaginated({ page: 1, search: 'xc-9' });

    expect(whereOf()).toEqual({
      ...tenantPin,
      AND: [
        {
          OR: [
            { xconnectId: { contains: 'xc-9', mode: 'insensitive' } },
            { description: { contains: 'xc-9', mode: 'insensitive' } },
          ],
        },
      ],
    });
  });

  it('refuses a caller without network:read', async () => {
    ActiveRecordRegistry.configureForTest({ circuitTermination: delegate }, () => ({
      organizationId: orgId,
      permissions: new Set(),
    }));

    await expect(CircuitTerminationRecord.listPaginated({ page: 1 })).rejects.toThrow();
    expect(delegate.findMany).not.toHaveBeenCalled();
  });

  it('gets one termination with its circuit through the tenant pin', async () => {
    delegate.findFirst.mockResolvedValue(row);

    const result = await CircuitTerminationRecord.findWithCircuitOrThrow('ct-1');

    expect(delegate.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'ct-1', ...tenantPin } }));
    expect(result.circuit.cid).toBe('CKT-1');
  });

  it('answers 404 for a termination of another org circuit', async () => {
    delegate.findFirst.mockResolvedValue(null);

    await expect(CircuitTerminationRecord.findWithCircuitOrThrow('foreign')).rejects.toThrow(NotFoundException);
  });
});
