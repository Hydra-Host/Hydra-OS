import { BadRequestException, forwardRef, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { LayerRecord } from '@repo/layers';
import { isLifecycleLiveBoot, isLiveOsSlug, LIVE_OS_SLUGS } from '@repo/utils';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { ConfigAtomWriter } from 'src/common/redis/config-atom-writer.service';
import { rescueSshKeys, TTL_RESCUE_SSH_KEYS_SECONDS } from 'src/common/redis/redis-keys';
import { LifecycleService, type LifecycleRequestOptions, type RebootRequest } from 'src/lifecycle/lifecycle.service';
import { LoggerService } from 'src/logger/logger.service';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { LiveOsReader } from 'src/zctrl/device-record/live-os.reader';
import { DeploymentPresenter } from './deployment.presenter';
import type { DeploymentAggregate } from './types/deployments.types';

export type RescueAccess = 'renter' | 'operator';

export type RescueActor = Pick<RebootRequest, 'userId' | 'organizationId' | 'source' | 'triggeredByEmail'>;

@Injectable()
export class RescueModeService {
  constructor(
    private readonly deviceContextService: DeviceContextService,
    private readonly configAtomWriter: ConfigAtomWriter,
    private readonly liveOsReader: LiveOsReader,
    @Inject(forwardRef(() => LifecycleService))
    private readonly lifecycleService: LifecycleService,
    @Logger(RescueModeService.name) private readonly logger: LoggerService,
  ) {}

  async activate(opts: {
    deviceId: string;
    aggregate: DeploymentAggregate;
    rescueOsSlug?: string;
    access: RescueAccess;
    actor: RescueActor;
    lifecycleOptions?: LifecycleRequestOptions;
  }): Promise<string> {
    const { deviceId, aggregate, rescueOsSlug, access } = opts;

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
    const job = await this.lifecycleService.requestReboot(
      {
        ...opts.actor,
        deviceId,
        deploymentId: aggregate.id,
        rescue: {
          deploymentId: aggregate.id,
          layerId: rescueLayer.id,
          priorLayerId: aggregate.rescueLayer?.id ?? null,
        },
        // inside the accepted job, so a refused request leaves the keys alone and a failed update stops the reboot
        prepare: async () => {
          if (access === 'renter') {
            const sshKeysStr = DeploymentPresenter.extractSshKeys(aggregate)
              .map((key) => key.key)
              .join('\n');
            await this.configAtomWriter.setString(
              zoneId,
              rescueSshKeys(deviceId),
              sshKeysStr,
              TTL_RESCUE_SSH_KEYS_SECONDS,
            );
          } else {
            // an operator rescue must not admit the renter, so drop keys an earlier renter rescue left behind
            await this.configAtomWriter.delKey(zoneId, rescueSshKeys(deviceId));
          }
        },
      },
      opts.lifecycleOptions,
    );

    return job.data.id;
  }

  async deactivate(opts: {
    deviceId: string;
    aggregate: Pick<DeploymentAggregate, 'id' | 'isLocked' | 'rescueLayer'>;
    actor: RescueActor;
    lifecycleOptions?: LifecycleRequestOptions;
  }): Promise<string> {
    const { deviceId, aggregate } = opts;

    if (!aggregate.rescueLayer || isLifecycleLiveBoot(aggregate.rescueLayer.slug)) {
      throw new BadRequestException('Deployment is not in rescue mode');
    }
    if (aggregate.isLocked) {
      throw new BadRequestException('Cannot deactivate rescue mode: deployment is locked');
    }

    const job = await this.lifecycleService.requestReboot(
      {
        ...opts.actor,
        deviceId,
        deploymentId: aggregate.id,
        rescue: { deploymentId: aggregate.id, layerId: null, priorLayerId: aggregate.rescueLayer.id },
      },
      opts.lifecycleOptions,
    );

    try {
      const { zoneId } = await this.deviceContextService.resolveZoneContext(deviceId);
      await this.configAtomWriter.delKey(zoneId, rescueSshKeys(deviceId));
    } catch (error) {
      this.logger.warn(
        `Failed to delete rescue ssh_pub_keys for rescue deactivate of ${deviceId}: ${getErrorMessage(error)}`,
      );
    }

    return job.data.id;
  }
}
