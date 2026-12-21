import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { JobStatus, JobType } from '@repo/database';
import { LayerRecord } from '@repo/layers';
import { isLifecycleLiveBoot, isLiveOsSlug, LIVE_OS_SLUGS } from '@repo/utils';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { ConfigAtomWriter } from 'src/common/redis/config-atom-writer.service';
import { rescueSshKeys, TTL_RESCUE_SSH_KEYS_SECONDS } from 'src/common/redis/redis-keys';
import { BaremetalRecord } from 'src/devices/baremetal.record';
import { LoggerService } from 'src/logger/logger.service';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { LiveOsReader } from 'src/zctrl/device-record/live-os.reader';
import { ZctrlPowerControlService } from 'src/zctrl/lifecycle/power-control.service';
import { ServerTokenService } from 'src/zctrl/server-token/server-token.service';
import { DeploymentPresenter } from './deployment.presenter';
import type { DeploymentAggregate } from './types/deployments.types';

type RescueMutableRecord = {
  setRescueLayer: (rescueLayerId: string | null) => unknown;
  save: () => Promise<unknown>;
};

export type RescueAccess = 'renter' | 'operator';

@Injectable()
export class RescueModeService {
  constructor(
    private readonly deviceContextService: DeviceContextService,
    private readonly configAtomWriter: ConfigAtomWriter,
    private readonly serverTokenService: ServerTokenService,
    private readonly deviceRecordPublisher: DeviceRecordPublisher,
    private readonly liveOsReader: LiveOsReader,
    private readonly zctrlPowerControlService: ZctrlPowerControlService,
    @Logger(RescueModeService.name) private readonly logger: LoggerService,
  ) {}

  async activate(opts: {
    deviceId: string;
    aggregate: DeploymentAggregate;
    record: RescueMutableRecord;
    rescueOsSlug?: string;
    access: RescueAccess;
    opLabel: string;
  }): Promise<string> {
    const { deviceId, aggregate, record, rescueOsSlug, access, opLabel } = opts;

    if (aggregate.isLocked) {
      throw new BadRequestException('Cannot activate rescue mode: deployment is locked');
    }
    if (!DeploymentPresenter.isRescueModeEligible(aggregate)) {
      throw new BadRequestException(
        'Cannot activate rescue mode: rescue mode is only available when the deployment is provisioned, failed or offline',
      );
    }

    const slug = rescueOsSlug ?? (await this.liveOsReader.forDevice(deviceId)).slug;
    if (!isLiveOsSlug(slug)) {
      throw new BadRequestException(`Rescue boots a live OS (${LIVE_OS_SLUGS.join(', ')}); '${slug}' is not one`);
    }
    const rescueLayer = await LayerRecord.findBySlug(slug);
    if (!rescueLayer) {
      throw new NotFoundException('Rescue mode operating system not found');
    }
    if (aggregate.rescueLayer?.id === rescueLayer.id) {
      throw new BadRequestException('Device is already in requested mode');
    }

    const { zoneId } = await this.deviceContextService.resolveZoneContext(deviceId);
    if (access === 'renter') {
      const sshKeysStr = DeploymentPresenter.extractSshKeys(aggregate)
        .map((key) => key.key)
        .join('\n');
      await this.configAtomWriter.setString(zoneId, rescueSshKeys(deviceId), sshKeysStr, TTL_RESCUE_SSH_KEYS_SECONDS);
    } else {
      // an operator rescue must not admit the renter, so drop keys an earlier renter rescue left behind
      await this.configAtomWriter.delKey(zoneId, rescueSshKeys(deviceId));
    }

    record.setRescueLayer(rescueLayer.id);
    await record.save();

    return this.rebootIntoNewBootTarget(deviceId, opLabel);
  }

  async deactivate(opts: {
    deviceId: string;
    aggregate: Pick<DeploymentAggregate, 'isLocked' | 'rescueLayer'>;
    record: RescueMutableRecord;
    opLabel: string;
  }): Promise<string> {
    const { deviceId, aggregate, record, opLabel } = opts;

    if (!aggregate.rescueLayer || isLifecycleLiveBoot(aggregate.rescueLayer.slug)) {
      throw new BadRequestException('Deployment is not in rescue mode');
    }
    if (aggregate.isLocked) {
      throw new BadRequestException('Cannot deactivate rescue mode: deployment is locked');
    }

    // Clear rescue OS before publishing/rebooting, else the stale rescue_os would be re-published.
    record.setRescueLayer(null);
    await record.save();

    try {
      const { zoneId } = await this.deviceContextService.resolveZoneContext(deviceId);
      await this.configAtomWriter.delKey(zoneId, rescueSshKeys(deviceId));
    } catch (error) {
      this.logger.warn(
        `Failed to delete rescue ssh_pub_keys for rescue deactivate of ${deviceId}: ${getErrorMessage(error)}`,
      );
    }

    return this.rebootIntoNewBootTarget(deviceId, opLabel);
  }

  private async rebootIntoNewBootTarget(deviceId: string, opLabel: string): Promise<string> {
    const { id: planId } = await BaremetalRecord.createJob({
      deviceId,
      jobType: JobType.Reboot,
      job: { reason: 'rescue_boot_target' },
      status: JobStatus.InProgress,
    });
    await this.serverTokenService.writeForDeviceBestEffort(deviceId, { requestId: planId, opLabel });

    try {
      const result = await this.deviceRecordPublisher.writeForDevice(deviceId, { requestId: planId });
      DeviceRecordPublisher.warnIfPublishSkipped(this.logger, result, opLabel, deviceId);
    } catch (error) {
      this.logger.warn(`Failed to publish device_record for ${opLabel} of ${deviceId}: ${getErrorMessage(error)}`);
    }

    try {
      await this.zctrlPowerControlService.rebootDevice(deviceId, planId, { bootDevice: 'pxe' });
    } catch (error) {
      await BaremetalRecord.settleDispatchedJob(planId, JobStatus.Failed, getErrorMessage(error)).catch(
        (settleError: unknown) =>
          this.logger.warn(`Failed to settle Job ${planId} after a failed reboot: ${getErrorMessage(settleError)}`),
      );
      throw error;
    }
    return planId;
  }
}
