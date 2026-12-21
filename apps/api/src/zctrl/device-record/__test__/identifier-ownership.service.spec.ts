// Proves IdentifierOwnershipService decides which lookup pointers a device may write and records each conflict.
// Setup: Prisma, the atom writer, config and logger are doubles; the zone is Z and the claimant device is B.
import type { ConfigService } from '@nestjs/config';
import type { ConfigAtomWriter } from 'src/common/redis';
import type { LoggerService } from 'src/logger/logger.service';
import type { PrismaClient } from 'src/prisma/prisma.client';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { IdentifierOwnershipService } from '../identifier-ownership.service';

const ZONE = 'Z';
const CLAIMANT = 'B';
const K1 = 'device:lookup:mac:aa-bb-cc-dd-ee-01';
const K2 = 'device:lookup:serial:sn1';

describe('IdentifierOwnershipService', () => {
  let findMany: Mock;
  let upsert: Mock;
  let updateMany: Mock;
  let readStrings: Mock;
  let warn: Mock;

  beforeEach(() => {
    findMany = vi.fn().mockResolvedValue([]);
    upsert = vi.fn().mockResolvedValue({});
    updateMany = vi.fn().mockResolvedValue({ count: 0 });
    readStrings = vi.fn().mockResolvedValue([null, null]);
    warn = vi.fn();
  });

  function build(mode?: string): IdentifierOwnershipService {
    const prisma = { device: { findMany }, deviceIdentifierConflict: { upsert, updateMany } };
    const config = { get: vi.fn().mockReturnValue(mode) };
    return new IdentifierOwnershipService(
      prisma as unknown as PrismaClient,
      { readStrings } as unknown as ConfigAtomWriter,
      config as unknown as ConfigService,
      { warn, log: vi.fn(), debug: vi.fn(), error: vi.fn() } as unknown as LoggerService,
    );
  }

  it.each([undefined, '', '  '])('defaults to observe when the setting is %j', async (value) => {
    const decision = await build(value).decide(ZONE, CLAIMANT, [K1, K2]);
    expect(decision.mode).toBe('observe');
  });

  it('fails construction on an unknown mode', () => {
    expect(() => build('strict')).toThrow(/HYDRAOS_IDENTIFIER_OWNERSHIP_MODE/);
  });

  it('allows each key when no key has an owner', async () => {
    const decision = await build().decide(ZONE, CLAIMANT, [K1, K2]);
    expect(decision.writableKeys).toEqual([K1, K2]);
    expect(decision.conflicts).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('allows a key that the claimant already owns', async () => {
    readStrings.mockResolvedValue([CLAIMANT, null]);
    const decision = await build().decide(ZONE, CLAIMANT, [K1, K2]);
    expect(decision.writableKeys).toEqual([K1, K2]);
    expect(decision.conflicts).toEqual([]);
  });

  it('allows a key whose owner has no live device row in the zone', async () => {
    readStrings.mockResolvedValue(['A', null]);
    const decision = await build().decide(ZONE, CLAIMANT, [K1, K2]);
    expect(decision.conflicts).toEqual([]);
    expect(findMany).toHaveBeenCalledWith({
      where: { id: { in: ['A'] }, zoneId: ZONE, deletedAt: null },
      select: { id: true },
    });
  });

  it('observe: reports the conflict, keeps the key writable and logs WOULD REFUSE', async () => {
    readStrings.mockResolvedValue(['A', null]);
    findMany.mockResolvedValue([{ id: 'A' }]);
    const decision = await build('observe').decide(ZONE, CLAIMANT, [K1, K2]);
    expect(decision.writableKeys).toEqual([K1, K2]);
    expect(decision.conflicts).toEqual([{ pointerKey: K1, ownerDeviceId: 'A' }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('WOULD REFUSE'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(K1));
    expect(upsert).toHaveBeenCalledWith({
      where: { zoneId_pointerKey_claimantDeviceId: { zoneId: ZONE, pointerKey: K1, claimantDeviceId: CLAIMANT } },
      create: expect.objectContaining({ ownerDeviceId: 'A', enforced: false }),
      update: expect.objectContaining({ ownerDeviceId: 'A', enforced: false, resolvedAt: null }),
    });
  });

  it('enforce: removes the contested key and logs REFUSED', async () => {
    readStrings.mockResolvedValue(['A', null]);
    findMany.mockResolvedValue([{ id: 'A' }]);
    const decision = await build('enforce').decide(ZONE, CLAIMANT, [K1, K2]);
    expect(decision.writableKeys).toEqual([K2]);
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ enforced: true }) }));
    const text = String(warn.mock.calls[0][0]);
    expect(text).toContain('REFUSED');
    expect(text).not.toContain('WOULD REFUSE');
  });

  it('closes the open rows of the claimant that are no longer contested', async () => {
    readStrings.mockResolvedValue(['A', null]);
    findMany.mockResolvedValue([{ id: 'A' }]);
    await build('enforce').decide(ZONE, CLAIMANT, [K1, K2]);
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        zoneId: ZONE,
        claimantDeviceId: CLAIMANT,
        enforced: true,
        resolvedAt: null,
        pointerKey: { notIn: [K1] },
      },
      data: { resolvedAt: expect.any(Date) },
    });
  });

  it('observe: does not close a row with enforced false when the claimant now owns the key', async () => {
    readStrings.mockResolvedValue([CLAIMANT, null]);
    await build('observe').decide(ZONE, CLAIMANT, [K1, K2]);
    for (const [args] of updateMany.mock.calls) {
      expect(args.where.enforced).toBe(true);
    }
  });

  it('observe: a failed owner read keeps each key writable', async () => {
    readStrings.mockRejectedValue(new Error('redis down'));
    const decision = await build('observe').decide(ZONE, CLAIMANT, [K1, K2]);
    expect(decision.writableKeys).toEqual([K1, K2]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('enforce: a failed owner read rejects', async () => {
    const failure = new Error('redis down');
    readStrings.mockRejectedValue(failure);
    await expect(build('enforce').decide(ZONE, CLAIMANT, [K1, K2])).rejects.toBe(failure);
  });

  it('returns at once for an empty key list', async () => {
    const decision = await build().decide(ZONE, CLAIMANT, []);
    expect(decision.writableKeys).toEqual([]);
    expect(readStrings).not.toHaveBeenCalled();
  });
});
