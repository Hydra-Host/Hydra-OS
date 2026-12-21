import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveOsRepublishConsumer } from '../live-os-republish.consumer';
import { LIVE_OS_CHANGED_JOB, LIVE_OS_REPUBLISH_ALL_JOB } from '../live-os-republish.types';

const ZONE_ID = '22222222-2222-4222-8222-222222222222';
const prisma = { device: { findMany: vi.fn() }, zone: { findMany: vi.fn() } };
const publisher = { writeForDevice: vi.fn().mockResolvedValue({ written: true }) };
const atomWriter = { readJson: vi.fn(), writeMulti: vi.fn(), deleteKeysIfValue: vi.fn().mockResolvedValue(1) };
const redis = { scan: vi.fn() };
const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };

function job(name: string, data: unknown) {
  return { name, data } as never;
}

describe('LiveOsRepublishConsumer', () => {
  let consumer: LiveOsRepublishConsumer;

  beforeEach(() => {
    vi.clearAllMocks();
    consumer = new LiveOsRepublishConsumer(prisma as never, publisher as never, atomWriter as never, redis as never, logger as never);
  });

  it('republishes one device', async () => {
    await consumer.process(job(LIVE_OS_CHANGED_JOB, { level: 'device', deviceId: '11111111-1111-4111-8111-111111111111' }));

    expect(publisher.writeForDevice).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111');
  });

  it('republishes the publishable devices of a device model one at a time and keeps going past a failed device', async () => {
    const MODEL_ID = '33333333-3333-4333-8333-333333333333';
    prisma.device.findMany.mockResolvedValueOnce([{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }]);
    publisher.writeForDevice.mockRejectedValueOnce(new Error('zone redis down'));

    await consumer.process(job(LIVE_OS_CHANGED_JOB, { level: 'device-model', deviceModelId: MODEL_ID }));

    expect(prisma.device.findMany.mock.calls[0]?.[0]).toMatchObject({
      where: { deviceModelId: MODEL_ID, deletedAt: null, zoneId: { not: null } },
    });
    expect(publisher.writeForDevice.mock.calls.map((call) => call[0])).toEqual(['d1', 'd2', 'd3']);
    expect(redis.scan).not.toHaveBeenCalled();
  });

  it('republishes a zone without touching servers that set their own live OS, and deletes its placeholders', async () => {
    prisma.device.findMany.mockResolvedValueOnce([{ id: 'd1' }]);
    redis.scan.mockResolvedValueOnce(['0', [`${ZONE_ID}:device:p1:device_record`, `${ZONE_ID}:device:d9:device_record`]]);
    atomWriter.readJson
      .mockResolvedValueOnce({ value: { id: 'p1', is_placeholder: true } })
      .mockResolvedValueOnce(['mac:aabbccddee01'])
      .mockResolvedValueOnce({ value: { id: 'd9', is_placeholder: false } });

    await consumer.process(job(LIVE_OS_CHANGED_JOB, { level: 'zone', zoneId: ZONE_ID }));

    expect(prisma.device.findMany.mock.calls[0]?.[0]).toMatchObject({
      where: { zoneId: ZONE_ID, AND: [{ OR: [{ server: null }, { server: { liveLayerId: null } }] }] },
    });
    expect(publisher.writeForDevice).toHaveBeenCalledWith('d1');
    expect(atomWriter.deleteKeysIfValue).toHaveBeenCalledTimes(1);
    expect(atomWriter.deleteKeysIfValue).toHaveBeenCalledWith(ZONE_ID, ['mac:aabbccddee01'], 'p1');
    expect(atomWriter.writeMulti).toHaveBeenCalledTimes(1);
    expect(atomWriter.writeMulti).toHaveBeenCalledWith(ZONE_ID, [
      { op: 'del', key: 'device:p1:device_record' },
      { op: 'del', key: 'device:p1:pointers' },
    ]);
  });

  it('deletes a placeholder record and its tracking key when it tracks no pointers', async () => {
    prisma.device.findMany.mockResolvedValueOnce([]);
    redis.scan.mockResolvedValueOnce(['0', [`${ZONE_ID}:device:p2:device_record`]]);
    atomWriter.readJson.mockResolvedValueOnce({ value: { id: 'p2', is_placeholder: true } }).mockResolvedValueOnce(null);

    await consumer.process(job(LIVE_OS_CHANGED_JOB, { level: 'zone', zoneId: ZONE_ID }));

    expect(atomWriter.deleteKeysIfValue).toHaveBeenCalledWith(ZONE_ID, [], 'p2');
    expect(atomWriter.writeMulti).toHaveBeenCalledWith(ZONE_ID, [
      { op: 'del', key: 'device:p2:device_record' },
      { op: 'del', key: 'device:p2:pointers' },
    ]);
  });

  it('leaves a non-placeholder record and its pointers alone', async () => {
    prisma.device.findMany.mockResolvedValueOnce([]);
    redis.scan.mockResolvedValueOnce(['0', [`${ZONE_ID}:device:d9:device_record`]]);
    atomWriter.readJson.mockResolvedValueOnce({ value: { id: 'd9', is_placeholder: false } });

    await consumer.process(job(LIVE_OS_CHANGED_JOB, { level: 'zone', zoneId: ZONE_ID }));

    expect(atomWriter.readJson).toHaveBeenCalledTimes(1);
    expect(atomWriter.deleteKeysIfValue).not.toHaveBeenCalled();
    expect(atomWriter.writeMulti).not.toHaveBeenCalled();
  });

  it('runs the zone step for each zone without its own live OS on a platform change', async () => {
    prisma.zone.findMany.mockResolvedValue([{ id: 'z1' }, { id: 'z2' }]);
    prisma.device.findMany.mockResolvedValue([]);
    redis.scan.mockResolvedValue(['0', []]);

    await consumer.process(job(LIVE_OS_CHANGED_JOB, { level: 'platform' }));

    expect(prisma.zone.findMany).toHaveBeenCalledWith({ where: { liveLayerId: null, deletedAt: null }, select: { id: true } });
    expect(prisma.device.findMany).toHaveBeenCalledTimes(2);
    expect(atomWriter.writeMulti).not.toHaveBeenCalled();
  });

  it('republishes every publishable device once', async () => {
    prisma.device.findMany.mockResolvedValueOnce([{ id: 'd1' }, { id: 'd2' }]);

    await consumer.process(job(LIVE_OS_REPUBLISH_ALL_JOB, {}));

    expect(publisher.writeForDevice).toHaveBeenCalledTimes(2);
  });
});
