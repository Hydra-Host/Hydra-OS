import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { Job } from 'bullmq';
import { REDIS_CLIENT } from 'src/common/redis';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { DEVICE_ATOM_SCAN_COUNT } from '../device-data-reconcile.types';
import { DeviceDataReconcilerCron } from '../device-data-reconciler.cron';
import { DeviceRecordPublisher } from '../device-record-publisher.service';

const ZONE_A = '550e8400-e29b-41d4-a716-446655440042';
const ZONE_B = '550e8400-e29b-41d4-a716-446655440043';

function recordKey(zoneId: string, deviceId: string): string {
  return `${zoneId}:device:${deviceId}:device_record`;
}

describe('DeviceDataReconcilerCron', () => {
  let cron: DeviceDataReconcilerCron;
  let prisma: { device: { findMany: Mock } };
  let publisher: { deleteTombstones: Mock; deleteOrphan: Mock; refreshOpenBootIntents: Mock };
  let redis: { scan: Mock };
  let telemetrySync: { reconcile: Mock };
  let logger: { debug: Mock; warn: Mock };

  async function build(env: Record<string, string> = {}): Promise<void> {
    prisma = { device: { findMany: vi.fn().mockResolvedValue([]) } };
    publisher = {
      deleteTombstones: vi
        .fn()
        .mockImplementation(async (_zoneId: string, ids: string[]) => ({ tornDown: ids.length, failed: 0 })),
      deleteOrphan: vi.fn().mockResolvedValue('deleted'),
      refreshOpenBootIntents: vi.fn(async () => ({ refreshed: 2, failed: 0 })),
    };
    redis = { scan: vi.fn().mockResolvedValue(['0', []]) };
    telemetrySync = { reconcile: vi.fn().mockResolvedValue(0) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DeviceDataReconcilerCron,
        { provide: PrismaClient, useValue: prisma },
        { provide: DeviceRecordPublisher, useValue: publisher },
        { provide: DeviceTelemetrySync, useValue: telemetrySync },
        { provide: REDIS_CLIENT, useValue: redis },
        { provide: ConfigService, useValue: { get: (key: string) => env[key] } },
        {
          provide: `LoggerService${DeviceDataReconcilerCron.name}`,
          useValue: {
            log: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            verbose: vi.fn(),
            setContext: vi.fn().mockReturnThis(),
          },
        },
      ],
    }).compile();

    cron = module.get(DeviceDataReconcilerCron);
    logger = module.get(`LoggerService${DeviceDataReconcilerCron.name}`);
  }

  beforeEach(async () => build());
  afterEach(() => vi.restoreAllMocks());

  it('counts tombstone teardown failures without gating the hourly timer', async () => {
    prisma.device.findMany.mockResolvedValueOnce([{ id: 'deleted-1', zoneId: ZONE_A }]);
    publisher.deleteTombstones.mockResolvedValueOnce({ tornDown: 0, failed: 1 });

    await cron.process({} as Job);
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('0 torn down'));
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('1 failed'));

    redis.scan.mockClear();
    await cron.process({} as Job);
    expect(redis.scan).not.toHaveBeenCalled();
  });

  it('refreshes the open boot intents on the full-purge tick only', async () => {
    await cron.process({} as Job);
    await cron.process({} as Job);

    expect(publisher.refreshOpenBootIntents).toHaveBeenCalledTimes(1);
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('2 boot intent(s) refreshed'));
  });

  it('counts a failed boot intent refresh and still finishes the sweep', async () => {
    publisher.refreshOpenBootIntents.mockRejectedValueOnce(new Error('db down'));

    await expect(cron.process({} as Job)).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('boot intent refresh failed: db down'));
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('1 failed'));
  });

  it('warns and fails the whole chunk when deleteTombstones rejects', async () => {
    prisma.device.findMany.mockResolvedValueOnce([
      { id: 'deleted-1', zoneId: ZONE_A },
      { id: 'deleted-2', zoneId: ZONE_A },
    ]);
    publisher.deleteTombstones.mockRejectedValueOnce(new Error('redis down'));

    await expect(cron.process({} as Job)).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`device atom teardown failed for 2 device(s) in zone ${ZONE_A}`),
    );
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('2 failed'));
  });

  it('SCANs every device atom family on the full-purge tick and diffs the ids against live rows', async () => {
    redis.scan
      .mockResolvedValueOnce(['0', [recordKey(ZONE_A, 'orphan-1')]])
      .mockResolvedValueOnce(['0', [`${ZONE_A}:device:orphan-2:pointers`]]);

    await cron.process({} as Job);

    expect(redis.scan).toHaveBeenCalledTimes(4);
    expect(redis.scan).toHaveBeenCalledWith('0', 'MATCH', '*:device:*:device_record', 'COUNT', DEVICE_ATOM_SCAN_COUNT);
    expect(redis.scan).toHaveBeenCalledWith('0', 'MATCH', '*:device:*:pointers', 'COUNT', DEVICE_ATOM_SCAN_COUNT);
    expect(redis.scan).toHaveBeenCalledWith(
      '0',
      'MATCH',
      '*:device:*:config:netplan:*',
      'COUNT',
      DEVICE_ATOM_SCAN_COUNT,
    );
    expect(redis.scan).toHaveBeenCalledWith('0', 'MATCH', '*:device:*:secrets:*', 'COUNT', DEVICE_ATOM_SCAN_COUNT);
    expect(prisma.device.findMany.mock.calls[1][0]).toEqual({
      where: { id: { in: ['orphan-1', 'orphan-2'] }, deletedAt: null },
      select: { id: true, zoneId: true },
    });
    expect(publisher.deleteOrphan).toHaveBeenCalledTimes(2);
    expect(publisher.deleteOrphan).toHaveBeenCalledWith(ZONE_A, 'orphan-1');
    expect(publisher.deleteOrphan).toHaveBeenCalledWith(ZONE_A, 'orphan-2');
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('2 orphan(s) withdrawn, 0 placeholder(s) kept'));
  });

  it('tears down an id found only under a netplan or secrets key when no live row claims it', async () => {
    redis.scan
      .mockResolvedValueOnce(['0', []])
      .mockResolvedValueOnce(['0', []])
      .mockResolvedValueOnce(['0', [`${ZONE_A}:device:half-1:config:netplan:live`]])
      .mockResolvedValueOnce([
        '0',
        [`${ZONE_A}:device:stale-1:secrets:bmc:user`, `${ZONE_A}:device:stale-1:secrets:console:key`],
      ]);

    await cron.process({} as Job);

    expect(prisma.device.findMany.mock.calls[1][0].where.id).toEqual({ in: ['half-1', 'stale-1'] });
    expect(publisher.deleteOrphan).toHaveBeenCalledTimes(2);
    expect(publisher.deleteOrphan).toHaveBeenCalledWith(ZONE_A, 'half-1');
    expect(publisher.deleteOrphan).toHaveBeenCalledWith(ZONE_A, 'stale-1');
  });

  it('leaves a device with a live row in the scanned zone untouched', async () => {
    redis.scan.mockResolvedValueOnce(['0', [recordKey(ZONE_A, 'live-1'), recordKey(ZONE_A, 'orphan-1')]]);
    prisma.device.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'live-1', zoneId: ZONE_A }]);

    await cron.process({} as Job);

    expect(publisher.deleteOrphan).toHaveBeenCalledTimes(1);
    expect(publisher.deleteOrphan).toHaveBeenCalledWith(ZONE_A, 'orphan-1');
  });

  it('treats a live row published under another zone as an orphan of the scanned zone', async () => {
    redis.scan.mockResolvedValueOnce(['0', [recordKey(ZONE_A, 'moved-1')]]);
    prisma.device.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'moved-1', zoneId: ZONE_B }]);

    await cron.process({} as Job);

    expect(publisher.deleteOrphan).toHaveBeenCalledWith(ZONE_A, 'moved-1');
  });

  it('groups scanned ids per zone before diffing them', async () => {
    redis.scan.mockResolvedValueOnce([
      '0',
      [recordKey(ZONE_A, 'a-1'), recordKey(ZONE_B, 'b-1'), recordKey(ZONE_A, 'a-2')],
    ]);

    await cron.process({} as Job);

    expect(prisma.device.findMany.mock.calls[1][0].where.id).toEqual({ in: ['a-1', 'a-2'] });
    expect(prisma.device.findMany.mock.calls[2][0].where.id).toEqual({ in: ['b-1'] });
    expect(publisher.deleteOrphan).toHaveBeenCalledWith(ZONE_B, 'b-1');
  });

  it('checks every telemetry atom on the full-purge tick only, so a change whose mark was lost heals within the hour', async () => {
    telemetrySync.reconcile.mockResolvedValue(42);

    await cron.process({} as Job);
    await cron.process({} as Job);

    expect(telemetrySync.reconcile).toHaveBeenCalledTimes(1);
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('42 telemetry atom(s) corrected'));
  });

  it('counts a failed telemetry reconcile and still finishes the sweep', async () => {
    telemetrySync.reconcile.mockRejectedValue(new Error('redis down'));

    await expect(cron.process({} as Job)).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('telemetry atom reconcile failed: redis down'));
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('1 failed'));
  });

  it('does not SCAN on a windowed tick', async () => {
    await cron.process({} as Job);
    expect(redis.scan).toHaveBeenCalledTimes(4);

    redis.scan.mockClear();
    await cron.process({} as Job);
    expect(redis.scan).not.toHaveBeenCalled();
  });

  it('counts a placeholder record as kept rather than withdrawn', async () => {
    redis.scan.mockResolvedValueOnce(['0', [recordKey(ZONE_A, 'placeholder-1')]]);
    publisher.deleteOrphan.mockResolvedValueOnce('placeholder');

    await cron.process({} as Job);

    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('0 orphan(s) withdrawn, 1 placeholder(s) kept'));
  });

  it('continues the sweep when one orphan teardown rejects', async () => {
    redis.scan.mockResolvedValueOnce(['0', [recordKey(ZONE_A, 'orphan-1'), recordKey(ZONE_A, 'orphan-2')]]);
    publisher.deleteOrphan.mockRejectedValueOnce(new Error('Atom envelope schema mismatch'));

    await expect(cron.process({} as Job)).resolves.toBeUndefined();

    expect(publisher.deleteOrphan).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('orphan-1'));
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('1 orphan(s) withdrawn'));
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('1 failed'));
  });

  it('skips a chunk whose live-row lookup rejects without deleting anything from it', async () => {
    redis.scan.mockResolvedValueOnce(['0', [recordKey(ZONE_A, 'orphan-1')]]);
    prisma.device.findMany.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('db down'));

    await expect(cron.process({} as Job)).resolves.toBeUndefined();

    expect(publisher.deleteOrphan).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('sweep skipped 1 device(s)'));
  });

  it('warns and skips the sweep when SCAN rejects, still marking the hourly timer', async () => {
    redis.scan.mockRejectedValueOnce(new Error('redis down'));

    await expect(cron.process({} as Job)).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('SCAN failed'));
    expect(publisher.deleteOrphan).not.toHaveBeenCalled();

    redis.scan.mockClear();
    await cron.process({} as Job);
    expect(redis.scan).not.toHaveBeenCalled();
  });

  it('warns and skips a scanned key that is not a zone:device:id atom, and silently skips a lookup pointer', async () => {
    redis.scan.mockResolvedValueOnce(['0', ['garbage', `${ZONE_A}:device:lookup:mac:aa-bb`]]);

    await cron.process({} as Job);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith('Unrecognized device atom key shape: garbage — skipping');
    expect(prisma.device.findMany).toHaveBeenCalledTimes(1);
    expect(publisher.deleteOrphan).not.toHaveBeenCalled();
  });

  it('throws instead of silently acking a tick when disabled', async () => {
    await build({ DEVICE_DATA_RECONCILE_ENABLED: 'false' });

    await expect(cron.process({} as Job)).rejects.toThrow(/disabled/i);
    expect(prisma.device.findMany).not.toHaveBeenCalled();
  });
});
