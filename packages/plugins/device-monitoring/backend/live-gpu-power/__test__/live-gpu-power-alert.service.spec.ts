// Proves the live GPU power alert fires only for a device in the live image drawing more than its GPU-derived threshold
// with no GPU test running. Config comes from the real schema defaults; Thanos, Prisma, Redis and notifications are fakes.
import {
  getPluginConfigToken,
  PLUGIN_NOTIFICATIONS,
  PLUGIN_PRISMA_CLIENT,
  PLUGIN_REDIS_CLIENT,
  type PluginNotificationPublishInput,
} from '@hydrahost/plugin-sdk';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JobType, LifecycleJobPhase } from '@repo/database';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';

import { DeviceMonitoringConfigSchema } from '../../../schemas';
import { DEVICE_MONITORING_ADAPTER } from '../../prometheus/device-monitoring.service';
import { LiveGpuPowerAlertService, type LivePowerDevice } from '../live-gpu-power-alert.service';

const NOW = new Date('2026-12-22T12:00:00Z');
const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const INTERNAL_NAME = 'GPU-0001-aaaaa';
const SUPPLIER_ID = 'org-supplier';
const B300 = 'NVIDIA B300 SXM6 AC';
const RTX_5090 = 'NVIDIA GeForce RTX 5090';
const UNRATED = 'AMD Instinct MI300X';

function gpus(model: string, count: number): { model: string }[] {
  return Array.from({ length: count }, () => ({ model }));
}

function device(overrides: Partial<LivePowerDevice> = {}): LivePowerDevice {
  return {
    id: DEVICE_ID,
    name: 'node-1',
    internalName: INTERNAL_NAME,
    supplierId: SUPPLIER_ID,
    deviceModel: { slug: 'poweredge-xe9680' },
    server: { deployments: [] },
    lifecycleJobs: [],
    gpus: gpus(B300, 8),
    ...overrides,
  };
}

async function setup({
  watts = 6500,
  row = device(),
  configured = true,
  config = {},
}: {
  watts?: number;
  row?: LivePowerDevice;
  configured?: boolean;
  config?: Omit<z.input<typeof DeviceMonitoringConfigSchema>, 'thanosBaseUrl'>;
} = {}) {
  const adapter = {
    isConfigured: vi.fn().mockReturnValue(configured),
    proxyPrometheusQuery: vi.fn().mockResolvedValue({
      status: 'success',
      data: { resultType: 'vector', result: [{ metric: { hostname: INTERNAL_NAME }, value: [0, String(watts)] }] },
    }),
    getAvailableMetricsForDevice: vi.fn(),
  };
  const findDevices = vi.fn().mockResolvedValue([row]);
  const findMembers = vi.fn().mockResolvedValue([{ user: { id: 'user-1' } }, { user: { id: 'user-2' } }]);
  const prisma = { device: { findMany: findDevices }, member: { findMany: findMembers } };
  const publish = vi.fn<(input: PluginNotificationPublishInput) => Promise<void>>().mockResolvedValue(undefined);
  const redis = { setIfAbsent: vi.fn().mockResolvedValue(true) };
  const fullConfig = DeviceMonitoringConfigSchema.parse({ thanosBaseUrl: 'http://thanos', ...config });
  const moduleRef = await Test.createTestingModule({
    providers: [
      LiveGpuPowerAlertService,
      { provide: DEVICE_MONITORING_ADAPTER, useValue: adapter },
      { provide: getPluginConfigToken('device-monitoring'), useValue: fullConfig },
      { provide: PLUGIN_PRISMA_CLIENT, useValue: prisma },
      { provide: PLUGIN_NOTIFICATIONS, useValue: { publish } },
      { provide: PLUGIN_REDIS_CLIENT, useValue: redis },
    ],
  }).compile();
  const service = moduleRef.get(LiveGpuPowerAlertService);
  return { service, adapter, findDevices, publish, redis };
}

describe('LiveGpuPowerAlertService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('alerts the supplier when a device in the live image draws GPU-load power with no GPU test running', async () => {
    const { service, adapter, publish } = await setup();

    await service.check(NOW);

    expect(adapter.proxyPrometheusQuery).toHaveBeenCalledWith('/query', {
      query: 'max by (hostname) (min_over_time(bmc_chassis_power_watts[10m]))',
      time: String(NOW.getTime() / 1000),
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[0]).toMatchObject({
      type: 'device.live_gpu_power',
      userIds: ['user-1', 'user-2'],
      organizationId: SUPPLIER_ID,
      alertSeverity: 'error',
      threadKey: `live-gpu-power:${DEVICE_ID}`,
      idempotencyKey: `live-gpu-power:${DEVICE_ID}:${Math.floor(NOW.getTime() / 3_600_000)}`,
      details: expect.arrayContaining([{ label: 'Device', value: 'node-1' }]),
    });
    expect(JSON.stringify(publish.mock.calls[0]?.[0])).not.toContain(INTERNAL_NAME);
  });

  it('stays silent while a gpu_validation run is open or ended inside the sample window', async () => {
    const { service, findDevices, publish } = await setup({ row: device({ lifecycleJobs: [{ id: 'job-1' }] }) });

    await service.check(NOW);

    expect(publish).not.toHaveBeenCalled();
    const where = findDevices.mock.calls[0]?.[0]?.select?.lifecycleJobs?.where;
    expect(where.jobType.in).toEqual([JobType.GpuValidation, JobType.Benchmarks, JobType.InferenceBenchmarks]);
    expect(where.OR).toEqual([
      { phase: { notIn: [LifecycleJobPhase.COMPLETED, LifecycleJobPhase.FAILED, LifecycleJobPhase.ABORTED] } },
      { updatedAt: { gte: new Date(NOW.getTime() - 10 * 60_000) } },
    ]);
  });

  it('stays silent for a device that boots its deployed OS off disk', async () => {
    const row = device({ server: { deployments: [{ baseLayerId: 'ubuntu-24', rescueLayerId: null }] } });
    const { service, publish } = await setup({ row });

    await service.check(NOW);

    expect(publish).not.toHaveBeenCalled();
  });

  it('alerts for a deployed device that rescue mode booted into the live image', async () => {
    const row = device({ server: { deployments: [{ baseLayerId: 'ubuntu-24', rescueLayerId: 'live' }] } });
    const { service, publish } = await setup({ row });

    await service.check(NOW);

    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('sets the threshold of an 8x B300 host at half its rated GPU power, 4400 W', async () => {
    const above = await setup({ watts: 4401 });
    await above.service.check(NOW);
    expect(above.publish.mock.calls[0]?.[0]?.details).toContainEqual({ label: 'Threshold', value: '4400 W' });

    const at = await setup({ watts: 4400 });
    await at.service.check(NOW);
    expect(at.publish).not.toHaveBeenCalled();
  });

  it('sets the threshold of a 4x RTX 5090 host at 1150 W', async () => {
    const row = device({ gpus: gpus(RTX_5090, 4) });

    const above = await setup({ watts: 1151, row });
    await above.service.check(NOW);
    expect(above.publish).toHaveBeenCalledTimes(1);

    const at = await setup({ watts: 1150, row });
    await at.service.check(NOW);
    expect(at.publish).not.toHaveBeenCalled();
  });

  it('rates an Intel Gaudi2 host like any other accelerator: 8x Gaudi2 gets 2400 W', async () => {
    const row = device({ gpus: gpus('Intel Gaudi2', 8) });

    const above = await setup({ watts: 2401, row });
    await above.service.check(NOW);
    expect(above.publish).toHaveBeenCalledTimes(1);

    const at = await setup({ watts: 2400, row });
    await at.service.check(NOW);
    expect(at.publish).not.toHaveBeenCalled();
  });

  it('never alerts on a host with a GPU model missing from the table, and warns once a day naming it', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const row = device({ gpus: [...gpus(B300, 7), { model: UNRATED }] });
    const { service, publish, redis } = await setup({ watts: 9000, row });

    await service.check(NOW);
    redis.setIfAbsent.mockResolvedValue(false);
    await service.check(NOW);

    expect(publish).not.toHaveBeenCalled();
    expect(redis.setIfAbsent).toHaveBeenCalledWith(`live-gpu-power-no-threshold:${DEVICE_ID}`, '1', 86_400);
    const skips = warn.mock.calls.filter(([message]) => String(message).includes('skips device'));
    expect(skips).toHaveLength(1);
    expect(String(skips[0]?.[0])).toContain(UNRATED);
  });

  it('never alerts on a host with no GPU inventory', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { service, publish } = await setup({ watts: 9000, row: device({ gpus: [] }) });

    await service.check(NOW);

    expect(publish).not.toHaveBeenCalled();
    expect(warn.mock.calls.some(([message]) => String(message).includes('has no GPU inventory'))).toBe(true);
  });

  it('lets operator table entries add a model and replace a rated wattage', async () => {
    const added = await setup({
      watts: 1000,
      row: device({ gpus: gpus(UNRATED, 4) }),
      config: { liveGpuPowerAlertGpuWatts: { [UNRATED]: 450 } },
    });
    await added.service.check(NOW);
    expect(added.publish).toHaveBeenCalledTimes(1);

    const replaced = await setup({ watts: 6500, config: { liveGpuPowerAlertGpuWatts: { [B300]: 2000 } } });
    await replaced.service.check(NOW);
    expect(replaced.publish).not.toHaveBeenCalled();
  });

  it('lets the device model override win over the GPU-derived threshold', async () => {
    const quiet = await setup({ watts: 6500, config: { liveGpuPowerAlertWattsByModel: { 'poweredge-xe9680': 9000 } } });
    await quiet.service.check(NOW);
    expect(quiet.publish).not.toHaveBeenCalled();

    const loud = await setup({
      watts: 2500,
      row: device({ gpus: [{ model: UNRATED }] }),
      config: { liveGpuPowerAlertWattsByModel: { 'poweredge-xe9680': 2000 } },
    });
    await loud.service.check(NOW);
    expect(loud.publish).toHaveBeenCalledTimes(1);
  });

  it('skips the inventory lookup when no host draws more than one GPU of the lowest-rated model', async () => {
    const { service, findDevices } = await setup({ watts: 25 });

    await service.check(NOW);

    expect(findDevices).not.toHaveBeenCalled();
  });

  it('leaves the tick to the replica that holds the lock', async () => {
    const { service, adapter, redis } = await setup();
    redis.setIfAbsent.mockResolvedValue(false);

    await service.sweep();

    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('logs and notifies nobody when the device has no supplier organization', async () => {
    const { service, publish } = await setup({ row: device({ supplierId: null }) });

    await service.check(NOW);

    expect(publish).not.toHaveBeenCalled();
  });

  it('queries nothing when the Thanos query API is not configured', async () => {
    const { service, adapter, redis } = await setup({ configured: false });

    await service.sweep();

    expect(redis.setIfAbsent).not.toHaveBeenCalled();
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });
});
