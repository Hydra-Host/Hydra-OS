// proves the zone results workers follow the approved live zones: one source per zone on its own prefix, none for
// a pending zone, and a failed zone query leaves the attached sources alone. The sink and the database are fakes.
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { PrismaClient } from 'src/prisma/prisma.client';
import { LoggerService } from 'src/logger/logger.service';
import { type ZoneResultSink } from '../zone-result-sink';
import { ZoneResultsWorkersService } from '../zone-results-workers.service';

const sourceOf = (zoneId: string) => ({
  label: `results:${zoneId}`,
  prefix: zoneId,
  queueName: 'inbox',
  zoneId,
});

describe('ZoneResultsWorkersService', () => {
  let findMany: Mock;
  let attach: Mock;
  let detach: Mock;
  let error: Mock;
  let log: Mock;
  let service: ZoneResultsWorkersService;

  beforeEach(() => {
    findMany = vi.fn();
    attach = vi.fn();
    detach = vi.fn().mockResolvedValue(undefined);
    error = vi.fn();
    log = vi.fn();
    const prisma = Object.assign(Object.create(PrismaClient.prototype), { zone: { findMany } });
    const sink: ZoneResultSink = { attach, detach };
    const logger = Object.assign(Object.create(LoggerService.prototype), { error, log });
    service = new ZoneResultsWorkersService(prisma, sink, logger);
  });

  it('attaches one source for each live zone on the zone prefix', async () => {
    findMany.mockResolvedValue([{ id: 'z1' }, { id: 'z2' }]);

    await service.reconcile();

    expect(attach).toHaveBeenCalledTimes(2);
    expect(attach).toHaveBeenCalledWith(sourceOf('z1'));
    expect(attach).toHaveBeenCalledWith(sourceOf('z2'));
  });

  it('asks only for approved zones that are not deleted', async () => {
    findMany.mockResolvedValue([]);

    await service.reconcile();

    expect(findMany).toHaveBeenCalledWith({
      where: { deletedAt: null, approvalState: 'APPROVED' },
      select: { id: true },
    });
    expect(attach).not.toHaveBeenCalled();
  });

  it('detaches a zone that is gone and attaches no second source for a zone it has', async () => {
    findMany.mockResolvedValueOnce([{ id: 'z1' }, { id: 'z2' }]).mockResolvedValueOnce([{ id: 'z2' }]);

    await service.reconcile();
    await service.reconcile();

    expect(attach).toHaveBeenCalledTimes(2);
    expect(detach).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledWith('results:z1');
    expect([...service.zoneIds]).toEqual(['z2']);
  });

  it('keeps the sources it has when the zone query fails', async () => {
    findMany.mockResolvedValueOnce([{ id: 'z1' }]).mockRejectedValueOnce(new Error('db down'));

    await service.reconcile();
    await service.reconcile();

    expect(detach).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect([...service.zoneIds]).toEqual(['z1']);
  });

  it('detaches each source on module destroy', async () => {
    findMany.mockResolvedValue([{ id: 'z1' }, { id: 'z2' }]);
    await service.reconcile();

    await service.onModuleDestroy();

    expect(detach).toHaveBeenCalledWith('results:z1');
    expect(detach).toHaveBeenCalledWith('results:z2');
    expect(service.zoneIds.size).toBe(0);
  });

  it('logs each attach and detach of a zone source', async () => {
    findMany.mockResolvedValueOnce([{ id: 'z1' }]).mockResolvedValueOnce([]);

    await service.reconcile();
    await service.reconcile();

    expect(log).toHaveBeenNthCalledWith(1, 'attached zone results source label=results:z1 prefix=z1');
    expect(log).toHaveBeenNthCalledWith(2, 'detached zone results source label=results:z1');
  });

  it('reconciles once at bootstrap', async () => {
    findMany.mockResolvedValue([{ id: 'z1' }]);

    await service.onApplicationBootstrap();

    expect(attach).toHaveBeenCalledWith(sourceOf('z1'));
  });
});
