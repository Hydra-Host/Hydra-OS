import { Injectable, NotFoundException } from '@nestjs/common';
import { ServerLifecycleStatus } from '@repo/database';
import { LayerRecord } from '@repo/layers';
import { LIFECYCLE_LIVE_BOOT_SLUG } from '@repo/utils';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { ConfigAtomWriter } from 'src/common/redis/config-atom-writer.service';
import { rescueSshKeys } from 'src/common/redis/redis-keys';
import { withTransitionCause } from 'src/devices/device-status-effects/transition-cause';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { z } from 'zod';
import { DeviceRecordPublisher } from '../device-record/device-record-publisher.service';
import { NetplanRedisWriterService } from '../netplan/netplan-redis-writer.service';

/** Boot target a rescue toggle sets on a deployment, kept on the Reboot job payload so a failed job can put the prior one back. */
export const RescueBootTargetSchema = z.object({
  deploymentId: z.string(),
  layerId: z.string().nullable(),
  priorLayerId: z.string().nullable(),
});
export type RescueBootTarget = z.infer<typeof RescueBootTargetSchema>;

@Injectable()
export class LifecyclePreparationService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly netplanWriter: NetplanRedisWriterService,
    private readonly deviceRecordPublisher: DeviceRecordPublisher,
    private readonly configAtomWriter: ConfigAtomWriter,
    @Logger(LifecyclePreparationService.name)
    private readonly logger: LoggerService,
  ) {}

  async prepareForProvision(deviceId: string, jobId: string): Promise<void> {
    this.logger.log(`Preparing device ${deviceId} for provisioning`, jobId);

    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: { id: true, zoneId: true, server: { select: { lifecycleStatus: true } } },
    });

    if (!device) {
      throw new NotFoundException(`Device ${deviceId} not found`);
    }

    await this.prisma.device.update({
      where: { id: device.id },
      data: {
        lastJobId: jobId,
        server: {
          upsert: {
            create: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING },
            update: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING },
          },
        },
      },
    });

    await this.setDeploymentRescueOs(device.id, 'brokkr-discovery', jobId);
    await this.dropRescueKeys(device.id, device.zoneId, jobId);

    try {
      const result = await this.deviceRecordPublisher.writeForDevice(device.id, { requestId: jobId });
      DeviceRecordPublisher.warnIfPublishSkipped(this.logger, result, 'prepareForProvision', device.id, jobId);
    } catch (error) {
      this.logger.warn(
        `Failed to publish device_record atom after prepareForProvision ${device.id}: ${getErrorMessage(error)}`,
        jobId,
      );
    }

    this.logger.log(`Device ${deviceId} prepared for provisioning`, jobId);
  }

  async readServerLifecycle(deviceId: string): Promise<ServerLifecycleStatus | null> {
    const server = await this.prisma.server.findUnique({ where: { deviceId }, select: { lifecycleStatus: true } });
    return server?.lifecycleStatus ?? null;
  }

  /** Puts back the boot target a failed rescue toggle replaced. Never throws, so it cannot mask the reboot's own error. */
  async revertRescueBootTarget(deviceId: string, jobId: string, rescue: RescueBootTarget): Promise<void> {
    try {
      // only while it is still the target this job set: a newer one is not ours
      const { count } = await this.prisma.deployment.updateMany({
        where: { id: rescue.deploymentId, endDate: null, rescueLayerId: rescue.layerId },
        data: { rescueLayerId: rescue.priorLayerId },
      });
      if (count === 0) {
        return;
      }
    } catch (error) {
      this.logger.error(
        `Failed to restore the rescue boot target of device ${deviceId}: ${getErrorMessage(error)}`,
        undefined,
        jobId,
      );
      return;
    }
    await this.deviceRecordPublisher.republishBestEffort(this.logger, deviceId, 'revertRescueBootTarget', jobId);
    this.logger.log(`Device ${deviceId} rescue boot target restored after a failed reboot`, jobId);
  }

  async readActiveRescueLayerId(deviceId: string): Promise<string | null> {
    const deployment = await this.prisma.deployment.findFirst({
      where: { server: { deviceId }, endDate: null },
      orderBy: { startDate: 'desc' },
      select: { rescueLayerId: true },
    });
    return deployment?.rescueLayerId ?? null;
  }

  /** Undoes prepareForProvision's writes for a provision that failed before its saga was enqueued: no saga result
   * will ever move the server off PROVISIONING. Never throws, so it cannot mask the provision's own error. */
  async revertProvisionPreparation(
    deviceId: string,
    jobId: string,
    priorStatus: ServerLifecycleStatus | null,
    priorRescueLayerId: string | null,
  ): Promise<void> {
    if (!priorStatus || priorStatus === ServerLifecycleStatus.PROVISIONING) {
      return;
    }
    try {
      // Guarded on this job's stamp: a lifecycle job started since owns the status.
      const { count } = await withTransitionCause({ jobId, revert: true }, () =>
        this.prisma.server.updateMany({
          where: {
            deviceId,
            lifecycleStatus: ServerLifecycleStatus.PROVISIONING,
            device: { lastJobId: jobId, deletedAt: null },
          },
          data: { lifecycleStatus: priorStatus },
        }),
      );
      if (count === 0) {
        return;
      }
      // Only while it is still the target prepareForProvision set: a newer one is not ours.
      await this.prisma.deployment.updateMany({
        where: { server: { deviceId }, endDate: null, rescueLayer: { slug: LIFECYCLE_LIVE_BOOT_SLUG } },
        data: { rescueLayerId: priorRescueLayerId },
      });

      try {
        const result = await this.deviceRecordPublisher.writeForDevice(deviceId, { requestId: jobId });
        DeviceRecordPublisher.warnIfPublishSkipped(this.logger, result, 'revertProvisionPreparation', deviceId, jobId);
      } catch (error) {
        this.logger.warn(
          `Failed to republish device_record for revertProvisionPreparation of ${deviceId}: ${getErrorMessage(error)}`,
          jobId,
        );
      }

      this.logger.log(`Device ${deviceId} lifecycle restored to ${priorStatus} after a failed provision`, jobId);
    } catch (error) {
      this.logger.error(
        `Failed to restore the lifecycle of device ${deviceId} after a failed provision: ${getErrorMessage(error)}`,
        undefined,
        jobId,
      );
    }
  }

  async prepareForDeprovision(deviceId: string, jobId: string): Promise<void> {
    this.logger.log(`Preparing device ${deviceId} for deprovision`, jobId);

    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: { id: true, zoneId: true },
    });

    if (!device) {
      throw new NotFoundException(`Device ${deviceId} not found`);
    }

    await this.prisma.device.update({
      where: { id: device.id },
      data: {
        lastJobId: jobId,
        server: {
          upsert: {
            create: { lifecycleStatus: ServerLifecycleStatus.DEPROVISIONING },
            update: { lifecycleStatus: ServerLifecycleStatus.DEPROVISIONING },
          },
        },
      },
    });

    const zoneUuid = device.zoneId;
    if (zoneUuid) {
      await this.netplanWriter.deleteDeploy(zoneUuid, device.id);
      this.logger.log(`Deleted :deploy netplan from Redis for device ${deviceId}`, jobId);
    } else {
      this.logger.warn(`Device ${deviceId} has no zoneId — skipping :deploy netplan deletion`, jobId);
    }

    await this.setDeploymentRescueOs(device.id, 'brokkr-discovery', jobId);
    await this.dropRescueKeys(device.id, zoneUuid, jobId);
    try {
      const result = await this.deviceRecordPublisher.writeForDevice(device.id, { requestId: jobId });
      DeviceRecordPublisher.warnIfPublishSkipped(this.logger, result, 'prepareForDeprovision', device.id, jobId);
    } catch (error) {
      this.logger.warn(
        `Failed to publish device_record atom after prepareForDeprovision ${device.id}: ${getErrorMessage(error)}`,
        jobId,
      );
    }

    this.logger.log(`Device ${deviceId} prepared for deprovision`, jobId);
  }

  async setDeploymentRescueOs(deviceId: string, osSlug: string | null, jobId: string): Promise<void> {
    const deployment = await this.prisma.deployment.findFirst({
      where: { server: { deviceId }, endDate: null },
      orderBy: { startDate: 'desc' },
      select: { id: true },
    });
    if (!deployment) {
      return;
    }
    let rescueLayerId: string | null = null;
    if (osSlug) {
      const layer = await LayerRecord.findBySlug(osSlug);
      if (!layer) {
        this.logger.warn(`Rescue OS '${osSlug}' not found; deployment ${deployment.id} boot target unchanged`, jobId);
        return;
      }
      rescueLayerId = layer.id;
    }
    await this.prisma.deployment.update({
      where: { id: deployment.id },
      data: { rescueLayerId },
    });
  }

  // the renter's keys outlive the rental by up to 24 h, so a lifecycle boot drops them even with no active deployment left
  private async dropRescueKeys(deviceId: string, zoneId: string | null, jobId: string): Promise<void> {
    if (!zoneId) {
      return;
    }
    try {
      await this.configAtomWriter.delKey(zoneId, rescueSshKeys(deviceId));
    } catch (error) {
      this.logger.warn(`Failed to delete rescue ssh_pub_keys for ${deviceId}: ${getErrorMessage(error)}`, jobId);
    }
  }
}
