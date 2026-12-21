import { describe, expect, it, vi } from 'vitest';
import { clearStaleNatMappings, ensureNatMapping } from '../ensure-nat-mapping';

type InsideRow = { id: string };
type OutsideRow = { id: string; natInsideId: string | null; attached?: boolean; reserved?: boolean };

const makeTx = (inside: InsideRow[], outside: OutsideRow[]) => ({
  $queryRaw: vi.fn().mockResolvedValueOnce(inside).mockResolvedValueOnce(outside),
  ipAddress: {
    create: vi.fn().mockResolvedValue({}),
    update: vi.fn().mockResolvedValue({}),
  },
});

const params = {
  outsideAddress: '198.51.100.42',
  insideAddress: '10.0.0.5/24',
  organizationId: 'org-1',
  deviceId: 'device-1',
};

describe('ensureNatMapping', () => {
  it('rejects malformed addresses without touching the DB', async () => {
    const tx = makeTx([], []);
    expect(await ensureNatMapping(tx, { ...params, outsideAddress: 'nope' })).toBe('invalid');
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('skips when the inside (private) row does not exist yet', async () => {
    const tx = makeTx([], []);
    expect(await ensureNatMapping(tx, params)).toBe('inside-missing');
    expect(tx.ipAddress.create).not.toHaveBeenCalled();
  });

  it('creates the outside row linked to the inside row', async () => {
    const tx = makeTx([{ id: 'inside-1' }], []);
    expect(await ensureNatMapping(tx, params)).toBe('linked');
    expect(tx.ipAddress.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ address: '198.51.100.42', organizationId: 'org-1', natInsideId: 'inside-1' }),
    });
  });

  it('dry run reports a missing outside row as linked and creates nothing', async () => {
    const tx = makeTx([{ id: 'inside-1' }], []);
    expect(await ensureNatMapping(tx, { ...params, dryRun: true })).toBe('linked');
    expect(tx.ipAddress.create).not.toHaveBeenCalled();
  });

  it('dry run reports a stale outside row as linked and updates nothing', async () => {
    const tx = makeTx([{ id: 'inside-1' }], [{ id: 'out-1', natInsideId: 'old-inside' }]);
    expect(await ensureNatMapping(tx, { ...params, dryRun: true })).toBe('linked');
    expect(tx.ipAddress.update).not.toHaveBeenCalled();
  });

  it('leaves an already-correct mapping unchanged', async () => {
    const tx = makeTx([{ id: 'inside-1' }], [{ id: 'out-1', natInsideId: 'inside-1' }]);
    expect(await ensureNatMapping(tx, params)).toBe('unchanged');
    expect(tx.ipAddress.update).not.toHaveBeenCalled();
  });

  it('re-links an existing outside row pointing at a stale inside', async () => {
    const tx = makeTx([{ id: 'inside-1' }], [{ id: 'out-1', natInsideId: 'old-inside' }]);
    expect(await ensureNatMapping(tx, params)).toBe('linked');
    expect(tx.ipAddress.update).toHaveBeenCalledWith({
      where: { id: 'out-1' },
      data: { natInsideId: 'inside-1' },
    });
  });

  it('never re-points an outside row reserved as a prefix gateway', async () => {
    const tx = makeTx([{ id: 'inside-1' }], [{ id: 'out-1', natInsideId: 'old-inside', reserved: true }]);
    expect(await ensureNatMapping(tx, params)).toBe('outside-in-use');
    expect(tx.ipAddress.update).not.toHaveBeenCalled();
  });

  it('resolves the reserved flag from the Gateway table', async () => {
    const tx = makeTx([{ id: 'inside-1' }], []);
    await ensureNatMapping(tx, params);
    const outsideQuery = tx.$queryRaw.mock.calls[1]?.[0] as { strings: string[]; values: unknown[] };
    expect(outsideQuery.strings.join('')).toContain('FROM "Gateway"');
  });

  it('scopes the inside lookup to the device, not the whole organization', async () => {
    const tx = makeTx([{ id: 'inside-1' }], []);
    await ensureNatMapping(tx, params);
    const insideQuery = tx.$queryRaw.mock.calls[0]?.[0] as { strings: string[]; values: unknown[] };
    expect(insideQuery.strings.join('')).toContain('"Interface"');
    expect(insideQuery.values).toContain('device-1');
  });

  it('looks for a standalone outside row first, then for an attached one its insert would collide with', async () => {
    const tx = makeTx([{ id: 'inside-1' }], []);
    await ensureNatMapping(tx, params);
    const outsideQuery = tx.$queryRaw.mock.calls[1]?.[0] as { strings: string[]; values: unknown[] };
    const sql = outsideQuery.strings.join('?');
    expect(sql).toContain('"interfaceId" IS NULL OR ("vrfId" IS NULL AND address = ?::inet)');
    expect(sql).toContain('ORDER BY "interfaceId" IS NULL DESC');
  });

  it('reports an outside address held by an interface as in use, so the unique index never fails the caller transaction', async () => {
    const tx = makeTx([{ id: 'inside-1' }], [{ id: 'attached-1', natInsideId: null, attached: true }]);
    expect(await ensureNatMapping(tx, params)).toBe('outside-in-use');
    expect(tx.ipAddress.create).not.toHaveBeenCalled();
    expect(tx.ipAddress.update).not.toHaveBeenCalled();
  });
});

describe('clearStaleNatMappings', () => {
  it('casts only the valid keep addresses, so a malformed one cannot fail the statement and roll the sync back', async () => {
    const $executeRaw = vi.fn().mockResolvedValue(2);

    expect(await clearStaleNatMappings({ $executeRaw }, 'device-1', ['198.51.100.43', 'not-an-ip'])).toBe(2);

    expect($executeRaw.mock.calls[0][0].values).toEqual(['device-1', ['198.51.100.43']]);
  });
});
