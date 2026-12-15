import { describe, expect, it, vi } from 'vitest';
import { LOCKLESS_SAGAS as ZCTRL_LOCKLESS_SAGAS } from '../../../../../zctrl/src/bullmq/bullmq.types';
import { LOCKLESS_SAGAS, ZctrlQueueService, liveDeviceLockSaga } from '../zctrl-queue.service';

const ZONE_ID = '00000000-0000-4000-8000-000000000001';
const DEVICE_ID = 'fcb73315-7b2e-4c2d-9d5e-1a2b3c4d5e6f';
const OTHER_DEVICE_ID = '9a6dfe80-1111-4222-8333-444455556666';
const PLAN_ID = '2e52545f-0c1d-4e2f-8a9b-0123456789ab';

describe('liveDeviceLockSaga', () => {
  it('names the saga of a live job for the device', () => {
    expect(liveDeviceLockSaga([`${DEVICE_ID}-provision-${PLAN_ID}`], DEVICE_ID)).toBe('provision');
    expect(liveDeviceLockSaga([`${DEVICE_ID}-power_off-${PLAN_ID}`], DEVICE_ID)).toBe('power_off');
  });

  it("ignores other devices' jobs", () => {
    expect(liveDeviceLockSaga([`${OTHER_DEVICE_ID}-deprovision-${PLAN_ID}`], DEVICE_ID)).toBeNull();
  });

  it('ignores every saga the zone controller runs without the device lock', () => {
    const lockless = [
      `${DEVICE_ID}-device_health_check-${PLAN_ID}`,
      `${DEVICE_ID}-heartbeat-${PLAN_ID}`,
      `${DEVICE_ID}-power_status-${PLAN_ID}`,
      `${DEVICE_ID}-inventory_collection-${PLAN_ID}`,
      `${DEVICE_ID}-secret_reveal-${PLAN_ID}`,
    ];

    expect(liveDeviceLockSaga(lockless, DEVICE_ID)).toBeNull();
    expect(liveDeviceLockSaga([...lockless, `${DEVICE_ID}-deprovision-${PLAN_ID}`], DEVICE_ID)).toBe('deprovision');
  });

  it('names benchmarks as blocking because it takes the device lock on this zone controller', () => {
    expect(liveDeviceLockSaga([`${DEVICE_ID}-benchmarks-${PLAN_ID}`], DEVICE_ID)).toBe('benchmarks');
  });

  it('ignores cron, collection-dedup and plugin job ids', () => {
    expect(
      liveDeviceLockSaga(
        [
          `health-cron-${DEVICE_ID}`,
          `inventory-cron-${DEVICE_ID}`,
          `${DEVICE_ID}-inventory_collection`,
          `${ZONE_ID}-plugin-netbird-grant-${PLAN_ID}`,
        ],
        DEVICE_ID,
      ),
    ).toBeNull();
  });

  it('keeps power_status lockless: the commission credential check has no device, so its device slot is its plan id', () => {
    expect(LOCKLESS_SAGAS.has('power_status')).toBe(true);
  });

  it('matches the zone controller LOCKLESS_SAGAS exactly', () => {
    expect([...LOCKLESS_SAGAS].sort()).toEqual([...ZCTRL_LOCKLESS_SAGAS].sort());
  });
});

describe('ZctrlQueueService.findLiveDeviceLockSaga', () => {
  it("reads every not-yet-finished job id in the device's zone lifecycle queue", async () => {
    const service = new ZctrlQueueService(
      { host: 'localhost', port: 6379 } as never,
      {} as never,
      { log: vi.fn(), warn: vi.fn() } as never,
      {} as never,
    );
    const getRanges = vi.fn().mockResolvedValue([`${DEVICE_ID}-provision-${PLAN_ID}`]);
    const getLifecycleQueue = vi.spyOn(service, 'getLifecycleQueue').mockReturnValue({ getRanges } as never);

    await expect(service.findLiveDeviceLockSaga(ZONE_ID, DEVICE_ID)).resolves.toBe('provision');

    expect(getLifecycleQueue).toHaveBeenCalledWith(ZONE_ID);
    const [states, start, end] = getRanges.mock.calls[0];
    expect([...states].sort()).toEqual(['active', 'delayed', 'paused', 'prioritized', 'waiting', 'waiting-children']);
    expect([start, end]).toEqual([0, -1]);
  });
});
