import { Injectable } from '@nestjs/common';
import { ServerPowerStatus } from '@repo/database';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { Logger } from 'src/common/decorators/logger.decorator';
import { withPowerChangeSource } from 'src/devices/device-status-effects/power-change-source';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { LifecyclePreparationService, type RescueBootTarget } from 'src/zctrl/lifecycle/lifecycle-preparation.service';
import { ZctrlPowerControlService } from 'src/zctrl/lifecycle/power-control.service';
import { ServerTokenService } from 'src/zctrl/server-token/server-token.service';

const RESCUE_OP_LABEL = 'rescue boot target';

@Injectable()
export class RebootOperation {
  constructor(
    private readonly zctrlPowerControl: ZctrlPowerControlService,
    private readonly prisma: PrismaClient,
    private readonly deviceTelemetrySync: DeviceTelemetrySync,
    private readonly lifecyclePrep: LifecyclePreparationService,
    private readonly serverTokenService: ServerTokenService,
    private readonly deviceRecordPublisher: DeviceRecordPublisher,
    @Logger(RebootOperation.name) private readonly logger: LoggerService,
  ) {}

  async dispatch(deviceId: string, jobId: string, rescue?: RescueBootTarget): Promise<void> {
    if (!rescue) {
      await this.reboot(deviceId, jobId);
      return;
    }

    // the boot target goes in before the publish, else the stale rescue_os would be re-published
    await this.prisma.deployment.updateMany({
      where: { id: rescue.deploymentId, endDate: null },
      data: { rescueLayerId: rescue.layerId },
    });
    try {
      await this.serverTokenService.writeForDeviceBestEffort(deviceId, { requestId: jobId, opLabel: RESCUE_OP_LABEL });
      await this.deviceRecordPublisher.republishBestEffort(this.logger, deviceId, RESCUE_OP_LABEL, jobId);
      await this.reboot(deviceId, jobId, { bootDevice: 'pxe' });
    } catch (error) {
      await this.lifecyclePrep.revertRescueBootTarget(deviceId, jobId, rescue);
      throw error;
    }
  }

  private async reboot(deviceId: string, jobId: string, options?: { bootDevice: string }): Promise<void> {
    await withPowerChangeSource('power_command', () =>
      this.prisma.device.update({
        where: { id: deviceId },
        data: {
          lastJobId: jobId,
          server: {
            upsert: {
              create: { powerStatus: ServerPowerStatus.Rebooting },
              update: { powerStatus: ServerPowerStatus.Rebooting },
            },
          },
        },
      }),
    );
    this.deviceTelemetrySync.markDirty([deviceId]);
    await this.zctrlPowerControl.rebootDevice(deviceId, jobId, options);
  }
}
