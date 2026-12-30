// Proves the hub publishes exactly the zone controllers with an open window, per zone, and clears a stale atom.
import type { PluginEventBus } from '@hydrahost/plugin-sdk';
import { ZCTRL_MAINTENANCE_KEY } from '@repo/hub-zctrl-protocol';
import type Redis from 'ioredis';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigAtomWriter } from '../../../common/redis';
import type { LoggerService } from '../../../logger/logger.service';
import type { PrismaClient } from '../../../prisma/prisma.client';
import { ZctrlMaintenanceReconcilerService } from '../zctrl-maintenance-reconciler.service';

function build(opts: {
  devices: { name: string; zoneId: string }[];
  published: Record<string, { instanceIds: string[] }>;
}) {
  const findMany = vi.fn().mockResolvedValue(opts.devices);
  const keys = Object.keys(opts.published).map((zoneId) => `${zoneId}:${ZCTRL_MAINTENANCE_KEY}`);
  const redis = { scan: vi.fn().mockResolvedValue(['0', keys]) };
  const atomWriter = {
    readAtom: vi.fn((zoneId: string) => Promise.resolve(opts.published[zoneId] ?? null)),
    writeAtomJson: vi.fn().mockResolvedValue({ written: true }),
    delKey: vi.fn().mockResolvedValue(undefined),
  };
  const emit = vi.fn();
  const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const service = new ZctrlMaintenanceReconcilerService(
    { device: { findMany } } as unknown as PrismaClient,
    atomWriter as unknown as ConfigAtomWriter,
    redis as unknown as Redis,
    { emit, on: vi.fn(), off: vi.fn() } as unknown as PluginEventBus,
    logger as unknown as LoggerService,
  );
  return { service, atomWriter, findMany, logger, emit };
}

describe('ZctrlMaintenanceReconcilerService.reconcile', () => {
  beforeEach(() => vi.clearAllMocks());

  it('publishes the zone controllers with an open window under their zone', async () => {
    const { service, atomWriter, emit } = build({
      devices: [
        { name: 'spoke-a', zoneId: 'zone-1' },
        { name: 'spoke-b', zoneId: 'zone-1' },
      ],
      published: {},
    });

    await service.reconcile();

    expect(emit).toHaveBeenCalledExactlyOnceWith('zctrl.maintenance.changed', { zoneId: 'zone-1' });

    expect(atomWriter.writeAtomJson).toHaveBeenCalledExactlyOnceWith(
      'zone-1',
      ZCTRL_MAINTENANCE_KEY,
      { instanceIds: ['spoke-a', 'spoke-b'] },
      expect.anything(),
      0,
      { request_id: null },
    );
    expect(atomWriter.delKey).not.toHaveBeenCalled();
  });

  it('reads only live zone controllers whose window is still open', async () => {
    const { service, findMany } = build({ devices: [], published: {} });

    await service.reconcile();

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          role: 'Bridge',
          deletedAt: null,
          zoneId: { not: null },
          name: { not: null },
          maintenance: { some: { disabledAt: null } },
        }),
      }),
    );
  });

  it('leaves a matching atom alone', async () => {
    const { service, atomWriter, emit } = build({
      devices: [{ name: 'spoke-a', zoneId: 'zone-1' }],
      published: { 'zone-1': { instanceIds: ['spoke-a'] } },
    });

    await service.reconcile();

    expect(emit).not.toHaveBeenCalled();

    expect(atomWriter.writeAtomJson).not.toHaveBeenCalled();
    expect(atomWriter.delKey).not.toHaveBeenCalled();
  });

  it('rewrites the atom when a window closes on one of two zone controllers', async () => {
    const { service, atomWriter } = build({
      devices: [{ name: 'spoke-b', zoneId: 'zone-1' }],
      published: { 'zone-1': { instanceIds: ['spoke-a', 'spoke-b'] } },
    });

    await service.reconcile();

    expect(atomWriter.writeAtomJson).toHaveBeenCalledExactlyOnceWith(
      'zone-1',
      ZCTRL_MAINTENANCE_KEY,
      { instanceIds: ['spoke-b'] },
      expect.anything(),
      0,
      { request_id: null },
    );
  });

  it('keeps publishing the other zones when the publish of one zone fails', async () => {
    const { service, atomWriter, logger } = build({
      devices: [
        { name: 'spoke-a', zoneId: 'zone-1' },
        { name: 'spoke-c', zoneId: 'zone-2' },
      ],
      published: {},
    });
    atomWriter.writeAtomJson.mockRejectedValueOnce(new Error('redis down'));

    await service.reconcile();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('zone-1'));
    expect(atomWriter.writeAtomJson).toHaveBeenLastCalledWith(
      'zone-2',
      ZCTRL_MAINTENANCE_KEY,
      { instanceIds: ['spoke-c'] },
      expect.anything(),
      0,
      { request_id: null },
    );
  });

  it('rewrites an atom that it cannot read', async () => {
    const { service, atomWriter } = build({
      devices: [{ name: 'spoke-a', zoneId: 'zone-1' }],
      published: { 'zone-1': { instanceIds: ['spoke-a'] } },
    });
    atomWriter.readAtom.mockRejectedValueOnce(new Error('bad envelope'));

    await service.reconcile();

    expect(atomWriter.writeAtomJson).toHaveBeenCalledOnce();
  });

  it('does not report a publish that the writer refused', async () => {
    const { service, atomWriter, logger, emit } = build({ devices: [{ name: 'spoke-a', zoneId: 'zone-1' }], published: {} });
    atomWriter.writeAtomJson.mockResolvedValueOnce({ written: false, reason: 'suspended' });

    await service.reconcile();

    expect(logger.log).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('suspended'));
    expect(emit).not.toHaveBeenCalled();
  });

  it('clears the atom once the last window of the zone closes, so the zone controller returns to service', async () => {
    const { service, atomWriter, emit } = build({ devices: [], published: { 'zone-1': { instanceIds: ['spoke-a'] } } });

    await service.reconcile();

    expect(emit).toHaveBeenCalledExactlyOnceWith('zctrl.maintenance.changed', { zoneId: 'zone-1' });

    expect(atomWriter.delKey).toHaveBeenCalledExactlyOnceWith('zone-1', ZCTRL_MAINTENANCE_KEY);
    expect(atomWriter.writeAtomJson).not.toHaveBeenCalled();
  });
});
