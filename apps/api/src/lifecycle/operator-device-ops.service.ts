import { Injectable, NotFoundException } from '@nestjs/common';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import { RescueModeService, type RescueActor } from 'src/deployments/rescue-mode.service';
import { GpuValidationService, type GpuValidationOptions } from 'src/zctrl/benchmarks/gpu-validation.service';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { ZctrlInventoryCollectionService } from 'src/zctrl/lifecycle/inventory-collection.service';

// the job is attributed to the deployment customer, which the host reads itself
export type OperatorRescueActor = Omit<RescueActor, 'organizationId'>;

// Operator equivalents of `DeploymentsService`'s customer-facing discovery/GPU validation/rescue
// actions, keyed by deviceId and unscoped by tenant — the caller gates on instance-operator identity.
@Injectable()
export class OperatorDeviceOpsService {
  constructor(
    private readonly zctrlInventoryCollectionService: ZctrlInventoryCollectionService,
    private readonly gpuValidationService: GpuValidationService,
    private readonly deviceContextService: DeviceContextService,
    private readonly rescueModeService: RescueModeService,
  ) {}

  async forceDiscovery(deviceId: string): Promise<{ jobId: string }> {
    const { zoneId } = await this.deviceContextService.resolveBmcZoneContext(deviceId);
    return this.zctrlInventoryCollectionService.startInventoryCollection(deviceId, zoneId, 'manual');
  }

  async runGpuValidation(deviceId: string, options: GpuValidationOptions) {
    return this.gpuValidationService.runGpuValidation(deviceId, options);
  }

  async activateRescueMode(deviceId: string, actor: OperatorRescueActor, rescueOsSlug?: string): Promise<void> {
    const aggregate = await this.requireActiveDeploymentAggregate(deviceId);
    await this.rescueModeService.activate({
      deviceId,
      aggregate,
      rescueOsSlug,
      access: 'operator',
      actor: { ...actor, organizationId: aggregate.customerId },
      lifecycleOptions: { bypassMaintenanceGate: true },
    });
  }

  async deactivateRescueMode(deviceId: string, actor: OperatorRescueActor): Promise<void> {
    const aggregate = await this.requireActiveDeploymentAggregate(deviceId);
    await this.rescueModeService.deactivate({
      deviceId,
      aggregate,
      actor: { ...actor, organizationId: aggregate.customerId },
      lifecycleOptions: { bypassMaintenanceGate: true },
    });
  }

  private async requireActiveDeploymentAggregate(deviceId: string) {
    const aggregate = await DeploymentRecord.findAggregateUnscoped({
      where: { endDate: null, server: { deviceId } },
      orderBy: { createdAt: 'desc' },
    });
    if (!aggregate) {
      throw new NotFoundException('No active deployment for this device');
    }
    return aggregate;
  }
}
