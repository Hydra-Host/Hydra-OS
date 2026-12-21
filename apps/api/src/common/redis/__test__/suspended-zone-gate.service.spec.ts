// proves that the gate answers from a 30 second read of the suspended zones, keeps the last good set when a read fails and shares one read between concurrent callers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUSPENDED_ZONE_CACHE_MS, SuspendedZoneGate } from '../suspended-zone-gate.service';

function makeGate() {
  const prisma = { zone: { findMany: vi.fn().mockResolvedValue([{ id: 'z1' }]) } };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const gate = new SuspendedZoneGate(prisma as never, logger as never);
  return { gate, prisma, logger };
}

describe('SuspendedZoneGate', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('returns true for a zone of a suspended organization', async () => {
    const { gate, prisma } = makeGate();

    await expect(gate.isSuspended('z1')).resolves.toBe(true);
    await expect(gate.isSuspended('z2')).resolves.toBe(false);

    expect(prisma.zone.findMany).toHaveBeenCalledWith({
      where: { deletedAt: null, organization: { suspendedAt: { not: null } } },
      select: { id: true },
    });
  });

  it('reads the database once inside 30 seconds', async () => {
    const { gate, prisma } = makeGate();

    await gate.isSuspended('z1');
    vi.advanceTimersByTime(SUSPENDED_ZONE_CACHE_MS - 1);
    await gate.isSuspended('z1');

    expect(prisma.zone.findMany).toHaveBeenCalledOnce();
  });

  it('reads again after 30 seconds', async () => {
    const { gate, prisma } = makeGate();

    await gate.isSuspended('z1');
    vi.advanceTimersByTime(SUSPENDED_ZONE_CACHE_MS);
    prisma.zone.findMany.mockResolvedValue([]);

    await expect(gate.isSuspended('z1')).resolves.toBe(false);
    expect(prisma.zone.findMany).toHaveBeenCalledTimes(2);
  });

  it('returns false and warns when the first read fails', async () => {
    const { gate, prisma, logger } = makeGate();
    prisma.zone.findMany.mockRejectedValue(new Error('db down'));

    await expect(gate.isSuspended('z1')).resolves.toBe(false);
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it('keeps the last known suspended set when a later read fails', async () => {
    const { gate, prisma, logger } = makeGate();
    await gate.isSuspended('z1');
    vi.advanceTimersByTime(SUSPENDED_ZONE_CACHE_MS);
    prisma.zone.findMany.mockRejectedValue(new Error('db down'));

    await expect(gate.isSuspended('z1')).resolves.toBe(true);
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it('reads again on the next call after a failed read', async () => {
    const { gate, prisma } = makeGate();
    prisma.zone.findMany.mockRejectedValueOnce(new Error('db down'));

    await gate.isSuspended('z1');
    await expect(gate.isSuspended('z1')).resolves.toBe(true);

    expect(prisma.zone.findMany).toHaveBeenCalledTimes(2);
  });

  it('runs one read for concurrent callers', async () => {
    const { gate, prisma } = makeGate();

    await Promise.all([gate.isSuspended('z1'), gate.isSuspended('z2')]);

    expect(prisma.zone.findMany).toHaveBeenCalledOnce();
  });
});
