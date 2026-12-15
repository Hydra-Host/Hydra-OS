import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DeviceTokenRevocationReason } from '@repo/database';
import { Logger } from 'src/common/decorators/logger.decorator';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { endOpenRentalWithRevocation } from 'src/lifecycle/end-open-rental';
import { LoggerService } from 'src/logger/logger.service';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { ZctrlDeprovisionService } from 'src/zctrl/lifecycle/deprovision.service';
import { LifecyclePreparationService } from 'src/zctrl/lifecycle/lifecycle-preparation.service';

export interface DeprovisionContext {
  deploymentId: string;
}

@Injectable()
export class DeprovisionOperation {
  constructor(
    private readonly lifecyclePrep: LifecyclePreparationService,
    private readonly zctrlDeprovision: ZctrlDeprovisionService,
    private readonly deviceTokensService: DeviceTokensService,
    private readonly deviceContext: DeviceContextService,
    private readonly notifications: NotificationPublisherService,
    @Logger(DeprovisionOperation.name) private readonly logger: LoggerService,
  ) {}

  async assembleContext(deviceId: string, organizationId: string): Promise<DeprovisionContext> {
    const aggregate = await DeploymentRecord.findAggregateUnscoped({
      where: { endDate: null, server: { deviceId }, customerId: organizationId },
    });
    if (!aggregate) {
      throw new NotFoundException('No active deployment to deprovision for this device');
    }
    await this.assertDispatchable(deviceId);
    return { deploymentId: aggregate.id };
  }

  // Same precondition the zone controller dispatch enforces; checked before any write so a 400 changes nothing.
  async assertDispatchable(deviceId: string): Promise<void> {
    await this.deviceContext.resolve(deviceId);
  }

  /** Wipe-only path: re-check at dispatch so a rental that raced in after request gating cannot be wiped open. */
  async dispatchWithoutDeployment(params: { deviceId: string; jobId: string }): Promise<void> {
    const existing = await DeploymentRecord.findAggregateUnscoped({
      where: { endDate: null, server: { deviceId: params.deviceId } },
    });
    if (existing) {
      throw new BadRequestException('Device has an active deployment — end the rental instead of deprovisioning it');
    }

    await this.lifecyclePrep.prepareForDeprovision(params.deviceId, params.jobId);
    await this.zctrlDeprovision.deprovisionDevice(params.deviceId, params.jobId);
  }

  async dispatch(params: {
    deviceId: string;
    organizationId: string;
    deploymentId: string;
    jobId: string;
  }): Promise<void> {
    const record: DeploymentRecord | null = await DeploymentRecord.findOneUnscoped({
      where: { id: params.deploymentId, customerId: params.organizationId, endDate: null },
    });

    if (!record) {
      await this.deviceTokensService.revokeDeploymentTokensForDevice(
        params.deviceId,
        DeviceTokenRevocationReason.DEPLOYMENT_ENDED,
        `Deployment missing during deprovision job ${params.jobId}`,
      );
      throw new NotFoundException('No active deployment to deprovision for this device');
    }
    if (record.data.isLocked) {
      throw new BadRequestException('Cannot deprovision a locked deployment');
    }

    await this.lifecyclePrep.prepareForDeprovision(params.deviceId, params.jobId);
    await this.zctrlDeprovision.deprovisionDevice(params.deviceId, params.jobId);

    await endOpenRentalWithRevocation(this.deviceTokensService, record, {
      deviceId: params.deviceId,
      note: `Deployment ended by deprovision job ${params.jobId}`,
      notifications: this.notifications,
      warn: (message) => this.logger.warn(message),
    });
  }
}
