import { HOST_PLUGIN_ID, PLUGIN_EVENT_BUS, type HydraOsEventMap, type PluginEventBus } from '@hydrahost/plugin-sdk';
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { JobType, LifecycleJobPhase } from '@repo/database';
import { LifecycleJobRecord } from '@repo/lifecycle';
import { sleep } from '@repo/utils';
import { getErrorMessage } from 'src/common/error-utils';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import 'src/events/hydraos-events.types';

import { ClusterNetworkService, EAST_WEST_FAILED_CUSTOMER_ERROR } from '../cluster-network.service';
import { LifecycleService } from '../lifecycle.service';

// A fast result can land before the provision has parked itself in DEFERRED, so the lookup is retried briefly.
const LOOKUP_DELAYS_MS = [0, 2_000, 10_000];

// Finishes what the fabric hold started: a verified apply resumes the held provision, a failed apply ends it and
// releases whatever the apply left behind. A rental ended while its apply was in flight is released the same way.
@Injectable()
export class FabricHoldObserver implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FabricHoldObserver.name);
  private readonly unsubscribers: Array<() => void> = [];

  constructor(
    @Inject(PLUGIN_EVENT_BUS) private readonly eventBus: PluginEventBus,
    private readonly lifecycle: LifecycleService,
    private readonly clusterNetwork: ClusterNetworkService,
  ) {}

  onModuleInit(): void {
    const opts = { pluginId: HOST_PLUGIN_ID };
    this.unsubscribers.push(
      this.eventBus.on('deployment.fabric_applied', (e) => this.applied(e), opts),
      this.eventBus.on('deployment.fabric_failed', (e) => this.failed(e), opts),
    );
  }

  onModuleDestroy(): void {
    for (const off of this.unsubscribers.splice(0)) off();
  }

  private async applied(event: HydraOsEventMap['deployment.fabric_applied']): Promise<void> {
    try {
      const job = await this.heldProvision(event.deploymentId);
      if (job !== null && (await this.lifecycle.resumeDeferred(job.data.id))) return;
      if (await this.deploymentEnded(event.deploymentId)) {
        await this.releaseOrphan(event.deploymentId, event.deviceId, 'applied after its rental ended');
      }
    } catch (error) {
      this.logger.error(
        `Could not resume the provision held for deployment ${event.deploymentId}: ${getErrorMessage(error)}`,
      );
    }
  }

  private async failed(event: HydraOsEventMap['deployment.fabric_failed']): Promise<void> {
    if (event.operation !== 'apply') return;
    try {
      const job = await this.heldProvision(event.deploymentId);
      if (job !== null) {
        // The abort reason reaches the customer, so the zone controller's error stays in this log.
        this.logger.warn(
          `Ending the provision held for deployment ${event.deploymentId}: InfiniBand partition ` +
            `${event.pkey ?? 'unknown'} apply failed (${event.errorCode}): ${event.message}`,
        );
        await this.lifecycle.abortDeferred(job.data.id, EAST_WEST_FAILED_CUSTOMER_ERROR);
        return;
      }
      if (await this.deploymentEnded(event.deploymentId)) {
        await this.releaseOrphan(event.deploymentId, event.deviceId, 'failed to apply after its rental ended');
      }
    } catch (error) {
      this.logger.error(
        `Could not end the provision held for deployment ${event.deploymentId}: ${getErrorMessage(error)}`,
      );
    }
  }

  private async heldProvision(deploymentId: string): Promise<LifecycleJobRecord | null> {
    for (const delay of LOOKUP_DELAYS_MS) {
      if (delay > 0) await sleep(delay);
      const job: LifecycleJobRecord | null = await LifecycleJobRecord.findOneUnscoped({
        where: { deploymentId, jobType: JobType.Provision, phase: LifecycleJobPhase.DEFERRED },
      });
      if (job !== null) return job;
    }
    return null;
  }

  private async deploymentEnded(deploymentId: string): Promise<boolean> {
    const deployment: DeploymentRecord | null = await DeploymentRecord.findOneUnscoped({ where: { id: deploymentId } });
    return deployment !== null && deployment.data.endDate !== null;
  }

  private async releaseOrphan(deploymentId: string, deviceId: string | null, what: string): Promise<void> {
    if (deviceId === null) {
      this.logger.warn(`Fabric membership of deployment ${deploymentId} ${what}, but no device is known to release it`);
      return;
    }
    this.logger.warn(`Fabric membership of deployment ${deploymentId} ${what}; releasing it`);
    await this.clusterNetwork.detach(deploymentId, deviceId);
  }
}
