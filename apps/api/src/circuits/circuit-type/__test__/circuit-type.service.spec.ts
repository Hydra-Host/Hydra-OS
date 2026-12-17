import { ForbiddenException } from '@nestjs/common';
import { CircuitTypeRecord } from '@repo/global-catalogs';
import type { ContextService } from 'src/common/context/context.service';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CircuitRecord } from '../../circuit/circuit.record';
import { CircuitTypeService } from '../circuit-type.service';

const row = {
  id: 'ct-1',
  name: 'Cross Connect',
  slug: 'cross-connect',
  color: '22c55e',
  description: null,
  createdAt: new Date('2026-09-01T00:00:00Z'),
  updatedAt: new Date('2026-09-02T00:00:00Z'),
};

const meta = { page: 2, pageSize: 25, totalItems: 51, totalPages: 3 };

const build = () => new CircuitTypeService({ requireInstanceOperator: vi.fn() } as unknown as ContextService);

describe('CircuitTypeService', () => {
  afterEach(() => vi.restoreAllMocks());

  describe('list', () => {
    it('forwards the query, keeps meta and presents each row with its tenant-scoped circuit count', async () => {
      vi.spyOn(CircuitRecord, 'requireAction').mockImplementation(() => undefined);
      const listPaginated = vi
        .spyOn(CircuitTypeRecord, 'listPaginated')
        .mockResolvedValue({ data: [CircuitTypeRecord.fromRow(row)], meta });
      const counts = vi.spyOn(CircuitRecord, 'countByCircuitTypeIds').mockResolvedValue(new Map([['ct-1', 44]]));
      const query = { page: 2, pageSize: 25, sort: 'name:desc', search: 'cross' };

      const result = await build().list(query);

      expect(CircuitRecord.requireAction).toHaveBeenCalledWith('read');
      expect(listPaginated).toHaveBeenCalledWith(query);
      expect(counts).toHaveBeenCalledWith(['ct-1']);
      expect(result).toEqual({ data: [{ ...row, circuitCount: 44 }], meta });
    });

    it('reads 0 circuits for a type the count does not name', async () => {
      vi.spyOn(CircuitRecord, 'requireAction').mockImplementation(() => undefined);
      vi.spyOn(CircuitTypeRecord, 'listPaginated').mockResolvedValue({ data: [CircuitTypeRecord.fromRow(row)], meta });
      vi.spyOn(CircuitRecord, 'countByCircuitTypeIds').mockResolvedValue(new Map());

      const result = await build().list({ page: 1 });

      expect(result.data[0]?.circuitCount).toBe(0);
    });

    it('refuses a caller without network:read before it reads', async () => {
      vi.spyOn(CircuitRecord, 'requireAction').mockImplementation(() => {
        throw new ForbiddenException('network:read');
      });
      const listPaginated = vi.spyOn(CircuitTypeRecord, 'listPaginated');
      const find = vi.spyOn(CircuitTypeRecord, 'findByIdOrThrow');

      await expect(build().list({ page: 1 })).rejects.toThrow(ForbiddenException);
      await expect(build().findById('ct-1')).rejects.toThrow(ForbiddenException);
      expect(listPaginated).not.toHaveBeenCalled();
      expect(find).not.toHaveBeenCalled();
    });
  });

  it('findById presents the record with its circuit count', async () => {
    vi.spyOn(CircuitRecord, 'requireAction').mockImplementation(() => undefined);
    vi.spyOn(CircuitTypeRecord, 'findByIdOrThrow').mockResolvedValue(CircuitTypeRecord.fromRow(row));
    vi.spyOn(CircuitRecord, 'countByCircuitTypeIds').mockResolvedValue(new Map([['ct-1', 2]]));

    await expect(build().findById('ct-1')).resolves.toEqual({ ...row, circuitCount: 2 });
  });
});
