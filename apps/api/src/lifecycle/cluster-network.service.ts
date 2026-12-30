import {
  PLUGIN_EVENT_BUS,
  type ClusterAttachResult,
  type ClusterNetworkProvider,
  type PluginEventBus,
} from '@hydrahost/plugin-sdk';
import { BadRequestException, HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  isBrokkrInfinibandZone,
  ZoneEastWestNetworkType,
  ZoneInfinibandPartitionManager,
  ZoneNetworkType,
} from '@repo/database';

import { Logger } from '../common/decorators/logger.decorator';
import { getErrorMessage } from '../common/error-utils';
import { LoggerService } from '../logger/logger.service';
import { HOST_CONTRACT_REGISTRY, type HostContractRegistry } from '../plugin-host/host-contract-registry';
import { PrismaClient } from '../prisma/prisma.client';

const EAST_WEST_FABRIC = 'hydraos/east-west-fabric/v1';
const SDN_PROVIDER = 'hydraos/sdn-provider/v1';

export const EAST_WEST_FAILED_CUSTOMER_ERROR =
  'InfiniBand networking could not be set up for this server. Contact support.';

interface ClusterNetworkTarget {
  zoneId: string;
  organizationId: string;
  provider: ClusterNetworkProvider;
}

export interface ClusterNetworkAttachOutcome {
  /** Why the provision must wait before it reaches the zone controller; null once the fabric and the SDN provider are ready. */
  pendingReason: string | null;
}

@Injectable()
export class ClusterNetworkService {
  constructor(
    private readonly prisma: PrismaClient,
    @Inject(PLUGIN_EVENT_BUS) private readonly eventBus: PluginEventBus,
    @Logger(ClusterNetworkService.name) private readonly logger: LoggerService,
    @Inject(HOST_CONTRACT_REGISTRY) private readonly contracts: HostContractRegistry,
  ) {}

  // The east-west fabric attaches first, so its refusal lands before any SDN state exists; a later SDN failure undoes it.
  async attach(deploymentId: string, deviceId: string): Promise<ClusterNetworkAttachOutcome> {
    const fabric = await this.attachEastWest(deploymentId, deviceId);
    let sdn: ClusterAttachResult | null;
    try {
      sdn = await this.attachSdn(deploymentId, deviceId);
    } catch (error) {
      if (fabric !== null) await this.detachEastWest(deploymentId, deviceId);
      throw error;
    }
    return { pendingReason: fabric?.pendingReason ?? sdn?.pendingReason ?? null };
  }

  // Each detach is independent: a lookup error on one side must not leave the other side's membership behind.
  // propagateClientErrors lets a deliberate provider refusal (4xx) escape; outages still never block the wipe.
  async detach(deploymentId: string, deviceId: string, options?: { propagateClientErrors?: boolean }): Promise<void> {
    try {
      await this.detachSdn(deploymentId, deviceId);
    } catch (error) {
      this.logger.error(
        `SDN detach failed for device ${deviceId} (deployment ${deploymentId}): ${getErrorMessage(error)}`,
      );
      if (options?.propagateClientErrors && error instanceof HttpException && error.getStatus() < 500) throw error;
    }
    await this.detachEastWest(deploymentId, deviceId);
  }

  // Fail-closed on a provider error, an ambiguous provider choice, or a clusterable device with no SDN provider enabled.
  private async attachSdn(deploymentId: string, deviceId: string): Promise<ClusterAttachResult | null> {
    const target = await this.resolveTarget(deploymentId, deviceId, {
      requireDeployment: true,
      operation: 'attach',
    });
    if (!target) return null;

    const result = await target.provider.attach({
      deploymentId,
      deviceId,
      organizationId: target.organizationId,
      zoneId: target.zoneId,
    });

    // A pending attach emits nothing: the host attaches again on resume, and that call emits.
    if (result.pendingReason === undefined) {
      this.eventBus.emit('cluster.attached', {
        deploymentId,
        clusterId: result.clusterId,
        organizationId: target.organizationId,
      });
    }
    return result;
  }

  private async detachSdn(deploymentId: string, deviceId: string): Promise<void> {
    const target = await this.resolveTarget(deploymentId, deviceId, {
      requireDeployment: false,
      operation: 'detach',
    });
    if (!target) return;

    // A detach failure must never block the wipe: a stranded device with tenant data is worse than leaked SDN/IPAM
    // state an operator can reclaim. Deliberate operator-actionable refusals rethrow for detach() to optionally propagate.
    try {
      await target.provider.detach({ deploymentId, deviceId, organizationId: target.organizationId });
    } catch (error) {
      this.logger.error(
        `SDN detach failed for device ${deviceId} (deployment ${deploymentId}): ${getErrorMessage(error)}`,
      );
      if (error instanceof HttpException && error.getStatus() < 500) throw error;
      return;
    }

    this.eventBus.emit('cluster.detached', {
      deploymentId,
      clusterId: null,
      organizationId: target.organizationId,
    });
  }

  // Keyed on the zone's east-west type and only when `BROKKR` is that zone's partition manager, independent of the SDN
  // provider above.
  // A refusal can name UFM, an env var or another rental's partition, and the job error reaches the customer.
  private async attachEastWest(deploymentId: string, deviceId: string): Promise<ClusterAttachResult | null> {
    const target = await this.resolveEastWestTarget(deploymentId, deviceId, 'attach');
    if (!target) return null;
    try {
      return await target.provider.attach({
        deploymentId,
        deviceId,
        organizationId: target.organizationId,
        zoneId: target.zoneId,
      });
    } catch (error) {
      this.logger.error(
        `East-west fabric attach failed for device ${deviceId} (deployment ${deploymentId}) in zone ` +
          `${target.zoneId}: ${getErrorMessage(error)}`,
      );
      throw new Error(EAST_WEST_FAILED_CUSTOMER_ERROR);
    }
  }

  // Like SDN detach, a fabric failure is logged and never blocks the wipe.
  private async detachEastWest(deploymentId: string, deviceId: string): Promise<void> {
    try {
      const target =
        (await this.resolveEastWestTarget(deploymentId, deviceId, 'detach')) ??
        (await this.recordedEastWestTarget(deploymentId));
      if (!target) return;
      await target.provider.detach({ deploymentId, deviceId, organizationId: target.organizationId });
    } catch (error) {
      this.logger.error(
        `East-west fabric detach failed for device ${deviceId} (deployment ${deploymentId}): ${getErrorMessage(error)}`,
      );
    }
  }

  private async resolveEastWestTarget(
    deploymentId: string,
    deviceId: string,
    operation: 'attach' | 'detach',
  ): Promise<{ provider: ClusterNetworkProvider; zoneId: string; organizationId: string } | null> {
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: { zoneId: true, zone: { select: { eastWestNetworkType: true, infinibandPartitionManager: true } } },
    });
    const eastWestNetworkType = device?.zone?.eastWestNetworkType;
    if (!device?.zoneId || !eastWestNetworkType) return null;
    const provider = this.contracts.get(EAST_WEST_FABRIC, eastWestNetworkType);
    if (!provider) {
      if (isBrokkrInfinibandZone(device.zone)) {
        this.reportUnwritableFabric(deploymentId, deviceId, device.zoneId, operation);
      }
      return null;
    }
    if (device.zone?.infinibandPartitionManager !== ZoneInfinibandPartitionManager.BROKKR) {
      this.logger.log(
        `Zone ${device.zoneId} is ${eastWestNetworkType} but its partitions are managed by ` +
          `${device.zone?.infinibandPartitionManager ?? 'nobody'}; Hydra OS leaves the fabric alone for device ${deviceId}`,
      );
      return null;
    }

    const deployment = deploymentId
      ? await this.prisma.deployment.findUnique({ where: { id: deploymentId }, select: { customerId: true } })
      : null;
    if (!deployment) {
      if (operation === 'attach') {
        throw new NotFoundException(
          `No deployment ${deploymentId} found for ${eastWestNetworkType} networking on device ${deviceId}`,
        );
      }
      return null;
    }
    return { provider, zoneId: device.zoneId, organizationId: deployment.customerId };
  }

  // The partition can sit in a zone the device has left, as when a host moves mid-rental. The INFINIBAND provider
  // releases what it recorded for the deployment, in the zone it recorded it in, and nothing when it recorded nothing.
  private async recordedEastWestTarget(
    deploymentId: string,
  ): Promise<{ provider: ClusterNetworkProvider; organizationId: string } | null> {
    const provider = this.contracts.get(EAST_WEST_FABRIC, ZoneEastWestNetworkType.INFINIBAND);
    if (!provider || !deploymentId) return null;
    const deployment = await this.prisma.deployment.findUnique({
      where: { id: deploymentId },
      select: { customerId: true },
    });
    return deployment ? { provider, organizationId: deployment.customerId } : null;
  }

  // Attach throws, or the host would run outside any partition; the job error reaches the customer. Detach warns and
  // returns, so the wipe goes on.
  private reportUnwritableFabric(
    deploymentId: string,
    deviceId: string,
    zoneId: string,
    operation: 'attach' | 'detach',
  ): void {
    const state =
      `Zone ${zoneId} is ${ZoneEastWestNetworkType.INFINIBAND} with partition manager ` +
      `${ZoneInfinibandPartitionManager.BROKKR}, and no ${EAST_WEST_FABRIC} provider is bound for ` +
      `${ZoneEastWestNetworkType.INFINIBAND}.`;
    if (operation === 'detach') {
      this.logger.warn(
        `${state} Skipping the partition release of device ${deviceId} (deployment ${deploymentId}); ` +
          `the host may stay in its partition. The wipe continues.`,
      );
      return;
    }
    this.logger.error(
      `${state} Device ${deviceId} (deployment ${deploymentId}) cannot join a partition. Enable the ufm plugin ` +
        `(HYDRAOS_PLUGIN_UFM_ENABLED=true with UFM_PKEY_RANGES), or change the zone's InfiniBand partition manager.`,
    );
    throw new Error('InfiniBand networking is not available for this server. Contact support.');
  }

  private async resolveTarget(
    deploymentId: string,
    deviceId: string,
    options: { requireDeployment: boolean; operation: 'attach' | 'detach' },
  ): Promise<ClusterNetworkTarget | null> {
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: {
        zoneId: true,
        zone: { select: { networkType: true } },
        server: { select: { vpcCapable: true } },
      },
    });

    if (!device?.zoneId) return null;
    if (device.zone?.networkType !== ZoneNetworkType.VPC) return null;
    if (!device.server?.vpcCapable) return null;

    if (!deploymentId) {
      if (options.requireDeployment) {
        throw new BadRequestException(`Missing deployment id for cluster networking on device ${deviceId}`);
      }
      this.logger.warn(`No deployment id for cluster networking on device ${deviceId}`);
      return null;
    }

    const deployment = await this.prisma.deployment.findUnique({
      where: { id: deploymentId },
      select: { customerId: true },
    });
    if (!deployment) {
      if (options.requireDeployment) {
        throw new NotFoundException(`No deployment ${deploymentId} found for cluster networking on device ${deviceId}`);
      }
      this.logger.warn(`No deployment ${deploymentId} found for cluster networking on device ${deviceId}`);
      return null;
    }

    const provider =
      options.operation === 'detach'
        ? await this.detachProvider(deploymentId, deviceId)
        : this.attachProvider(deviceId, device.zoneId);
    if (!provider) return null;

    return { zoneId: device.zoneId, organizationId: deployment.customerId, provider };
  }

  // no zone stores an sdn choice, so an attach with several enabled providers cannot pick one and fails.
  private attachProvider(deviceId: string, zoneId: string): ClusterNetworkProvider | null {
    const choice = this.contracts.choose(SDN_PROVIDER, null);
    // the job error reaches the customer, so it stays generic and the operator detail goes to the log
    if (choice.status === 'off') {
      this.logger.error(
        `Device ${deviceId} is vpcCapable in VPC zone ${zoneId}, and no ${SDN_PROVIDER} provider is enabled. ` +
          `Enable an SDN provider plugin (for example HYDRAOS_PLUGIN_NETRIS_ENABLED=true), or make the zone FLAT, ` +
          `or set the server's vpcCapable to false.`,
      );
      throw new Error('VPC networking is not available for this server. Contact support.');
    }
    if (choice.status === 'required') {
      throw new Error(
        `Device ${deviceId} is clusterable in zone ${zoneId}, and ${choice.candidates.length} SDN providers are ` +
          `enabled (${choice.candidates.join(', ')}). No provision can pick one. Disable all but one SDN provider plugin.`,
      );
    }
    if (choice.status === 'missing') {
      throw new Error(`SDN provider '${choice.pluginId}' is not enabled, so device ${deviceId} cannot attach.`);
    }
    // the provider writes Cluster.provider from its own name, and a detach finds the provider by plugin id
    if (choice.implementation.provider !== choice.pluginId) {
      throw new Error(
        `SDN provider plugin ${choice.pluginId} names its clusters '${choice.implementation.provider}'. ` +
          `The names must match, or a detach of device ${deviceId} cannot find its provider.`,
      );
    }
    return choice.implementation;
  }

  private async detachProvider(deploymentId: string, deviceId: string): Promise<ClusterNetworkProvider | null> {
    const clusterDeployment = await this.prisma.clusterDeployment.findFirst({
      where: { deploymentId },
      select: { cluster: { select: { provider: true } } },
    });
    const stored = clusterDeployment?.cluster.provider ?? null;
    const choice = this.contracts.choose(SDN_PROVIDER, stored);
    if (choice.status === 'off') {
      this.logger.warn(
        `No ${SDN_PROVIDER} provider is enabled. Skipping the SDN detach of device ${deviceId} ` +
          `(deployment ${deploymentId}) in a VPC zone. The wipe continues.`,
      );
      return null;
    }
    if (choice.status === 'required') {
      this.logger.warn(
        `Multiple SDN providers registered (${choice.candidates.join(', ')}); ` +
          `cannot select one for detach of device ${deviceId} without cluster membership.`,
      );
      return null;
    }
    if (choice.status === 'missing') {
      this.logger.warn(
        `SDN provider '${choice.pluginId}' of deployment ${deploymentId} is not registered. ` +
          `Skipping the SDN detach of device ${deviceId}. The wipe continues.`,
      );
      return null;
    }
    if (stored === null) {
      this.logger.warn(
        `No cluster membership for deployment ${deploymentId}; falling back to provider '${choice.pluginId}' for detach cleanup`,
      );
    }
    return choice.implementation;
  }
}
