import {
  getPluginConfigToken,
  PLUGIN_NOTIFICATIONS,
  PLUGIN_PRISMA_CLIENT,
  PLUGIN_REDIS_CLIENT,
  type PluginNotifications,
  type PluginRedisClient,
} from '@hydrahost/plugin-sdk';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { JobType, LifecycleJobPhase, type PrismaClient } from '@repo/database';
import { getErrorMessage } from '@repo/utils';
import { z } from 'zod';

import { RATED_GPU_WATTS, type DeviceMonitoringConfig } from '../../schemas';
import { DEVICE_MONITORING_ADAPTER } from '../prometheus/device-monitoring.service';
import type { DeviceMonitoringAdapter } from '../prometheus/device-monitoring.types';

const DEVICE_MONITORING_CONFIG = getPluginConfigToken('device-monitoring');
const LOCK_KEY = 'cron-lock:device-monitoring-live-gpu-power';
const LOCK_TTL_SECONDS = 50;
const HOUR_MS = 60 * 60 * 1000;
const DAY_SECONDS = 24 * 60 * 60;
const TERMINAL_PHASES = [LifecycleJobPhase.COMPLETED, LifecycleJobPhase.FAILED, LifecycleJobPhase.ABORTED];
const GPU_TEST_JOB_TYPES = [JobType.GpuValidation, JobType.Benchmarks, JobType.InferenceBenchmarks];

const VectorSchema = z.object({
  resultType: z.literal('vector'),
  result: z.array(z.object({ metric: z.record(z.string(), z.string()), value: z.tuple([z.number(), z.string()]) })),
});

export interface LivePowerDevice {
  id: string;
  name: string;
  internalName: string | null;
  supplierId: string | null;
  deviceModel: { slug: string | null } | null;
  server: { deployments: { baseLayerId: string | null; rescueLayerId: string | null }[] } | null;
  lifecycleJobs: { id: string }[];
  gpus: { model: string }[];
}

// Live boots unless an open deployment boots its installed OS off disk: the rule the zone controller's iPXE chain applies.
export function bootsLiveImage(device: LivePowerDevice): boolean {
  const deployments = device.server?.deployments ?? [];
  return !deployments.some((deployment) => deployment.baseLayerId !== null && deployment.rescueLayerId === null);
}

@Injectable()
export class LiveGpuPowerAlertService {
  private readonly logger = new Logger(LiveGpuPowerAlertService.name);

  constructor(
    @Inject(DEVICE_MONITORING_ADAPTER) private readonly adapter: DeviceMonitoringAdapter,
    @Inject(DEVICE_MONITORING_CONFIG) private readonly config: DeviceMonitoringConfig,
    @Inject(PLUGIN_PRISMA_CLIENT) private readonly prisma: PrismaClient,
    @Inject(PLUGIN_NOTIFICATIONS) private readonly notifications: PluginNotifications,
    @Inject(PLUGIN_REDIS_CLIENT) private readonly redis: PluginRedisClient,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE, { name: 'device-monitoring-live-gpu-power' })
  async sweep(): Promise<void> {
    try {
      if (!this.adapter.isConfigured()) return;
      if (!(await this.redis.setIfAbsent(LOCK_KEY, '1', LOCK_TTL_SECONDS))) return;
      await this.check(new Date());
    } catch (error) {
      this.logger.error(`Live GPU power check failed: ${getErrorMessage(error)}`);
    }
  }

  async check(now: Date): Promise<void> {
    const minutes = this.config.liveGpuPowerAlertMinutes;
    const sustained = await this.sustainedWattsByHostname(minutes, now);
    const ratedWatts = this.ratedGpuWatts();
    // the lowest threshold any device can get: one GPU of the lowest-rated model, or the lowest override
    const floor = Math.min(
      this.config.liveGpuPowerAlertGpuFactor * Math.min(...Object.values(ratedWatts)),
      ...Object.values(this.config.liveGpuPowerAlertWattsByModel),
    );
    const hostnames = [...sustained].filter(([, watts]) => watts > floor).map(([hostname]) => hostname);
    if (hostnames.length === 0) return;

    const devices = await this.prisma.device.findMany({
      where: { deletedAt: null, OR: [{ internalName: { in: hostnames } }, { id: { in: hostnames } }] },
      select: {
        id: true,
        name: true,
        internalName: true,
        supplierId: true,
        deviceModel: { select: { slug: true } },
        server: {
          select: { deployments: { where: { endDate: null }, select: { baseLayerId: true, rescueLayerId: true } } },
        },
        // a run that just ended still shows in the sample window, so it counts as running for one window more
        lifecycleJobs: {
          where: {
            jobType: { in: GPU_TEST_JOB_TYPES },
            OR: [
              { phase: { notIn: TERMINAL_PHASES } },
              { updatedAt: { gte: new Date(now.getTime() - minutes * 60_000) } },
            ],
          },
          select: { id: true },
          take: 1,
        },
        gpus: { select: { model: true } },
      },
    });

    for (const device of devices) {
      const watts =
        (device.internalName !== null ? sustained.get(device.internalName) : undefined) ?? sustained.get(device.id);
      if (watts === undefined) continue;
      if (!bootsLiveImage(device) || device.lifecycleJobs.length > 0) continue;
      const threshold = await this.thresholdFor(device, ratedWatts);
      if (threshold === null || watts <= threshold) continue;
      await this.alert(device, watts, threshold, minutes, now);
    }
  }

  private ratedGpuWatts(): Record<string, number> {
    return { ...RATED_GPU_WATTS, ...this.config.liveGpuPowerAlertGpuWatts };
  }

  // null: no threshold can be derived, so the device is never alerted on rather than judged by a guessed number
  private async thresholdFor(device: LivePowerDevice, ratedWatts: Record<string, number>): Promise<number | null> {
    const slug = device.deviceModel?.slug;
    const override = slug != null ? this.config.liveGpuPowerAlertWattsByModel[slug] : undefined;
    if (override !== undefined) return override;
    if (device.gpus.length === 0) {
      await this.warnOncePerDay(device, 'has no GPU inventory');
      return null;
    }
    const unknown = [
      ...new Set(device.gpus.map((gpu) => gpu.model).filter((model) => ratedWatts[model] === undefined)),
    ];
    if (unknown.length > 0) {
      await this.warnOncePerDay(device, `has GPU models with no rated power: ${unknown.join(', ')}`);
      return null;
    }
    const total = device.gpus.reduce((sum, gpu) => sum + (ratedWatts[gpu.model] ?? 0), 0);
    return this.config.liveGpuPowerAlertGpuFactor * total;
  }

  private async warnOncePerDay(device: LivePowerDevice, reason: string): Promise<void> {
    if (!(await this.redis.setIfAbsent(`live-gpu-power-no-threshold:${device.id}`, '1', DAY_SECONDS))) return;
    this.logger.warn(
      `Live GPU power alert skips device ${device.internalName ?? device.name} (${device.id}): it ${reason}. Add the model to liveGpuPowerAlertGpuWatts or set liveGpuPowerAlertWattsByModel.`,
    );
  }

  // the lowest sample of the window, so one spike never alerts
  private async sustainedWattsByHostname(minutes: number, now: Date): Promise<Map<string, number>> {
    const response = await this.adapter.proxyPrometheusQuery('/query', {
      query: `max by (hostname) (min_over_time(bmc_chassis_power_watts[${minutes}m]))`,
      time: String(now.getTime() / 1000),
    });
    if (response.status !== 'success') {
      throw new Error(`Thanos query failed: ${response.error ?? response.status}`);
    }
    const watts = new Map<string, number>();
    for (const sample of VectorSchema.parse(response.data).result) {
      const hostname = sample.metric.hostname;
      const value = Number(sample.value[1]);
      if (hostname && Number.isFinite(value)) watts.set(hostname, value);
    }
    return watts;
  }

  private async alert(device: LivePowerDevice, watts: number, threshold: number, minutes: number, now: Date) {
    this.logger.warn(
      `[EVENT] Live GPU power: device ${device.internalName ?? device.name} (${device.id}) drew ${Math.round(watts)} W for ${minutes}m in the live image with no GPU test running (threshold ${threshold} W)`,
    );
    if (device.supplierId === null) {
      this.logger.warn(`Live GPU power alert for ${device.id} has no supplier organization to notify`);
      return;
    }
    const members = await this.prisma.member.findMany({
      where: { organizationId: device.supplierId, deletedAt: null, user: { kind: 'Human' } },
      select: { user: { select: { id: true } } },
    });
    await this.notifications.publish({
      type: 'device.live_gpu_power',
      idempotencyKey: `live-gpu-power:${device.id}:${Math.floor(now.getTime() / HOUR_MS)}`,
      userIds: members.map((member) => member.user.id),
      organizationId: device.supplierId,
      title: 'GPU power draw in live image',
      body: `${device.name} drew ${Math.round(watts)} W for ${minutes} minutes while booted into the live image, with no GPU test running. Its threshold is ${threshold} W.`,
      href: `/dcim/servers/${device.id}`,
      details: [
        { label: 'Device', value: device.name },
        { label: 'Lowest power in window', value: `${Math.round(watts)} W` },
        { label: 'Threshold', value: `${threshold} W` },
        { label: 'Window', value: `${minutes} minutes` },
      ],
      alertSeverity: 'error',
      threadKey: `live-gpu-power:${device.id}`,
      channels: { inApp: true, email: true },
    });
  }
}
