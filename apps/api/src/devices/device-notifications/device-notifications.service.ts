import { PLUGIN_EVENT_BUS, type PluginEventBus, type PluginNotificationDetail } from '@hydrahost/plugin-sdk';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Deployment, DeploymentLifecycleActionType, DeviceRole, JobType } from '@repo/database';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LoggerService } from 'src/logger/logger.service';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import type { TransitionCause } from '../device-status-effects/transition-cause';
import { StatusTransitionType } from '../device-status-effects/transitions';
import { DeviceNotificationsRepository } from './device-notifications.repository';
import { DeviceWithSupplierAndDeployment, SupplierWithMembersAndUsers } from './device-notifications.types';

/** What the status-effects queue captured when the transition was written. */
type TransitionContext = { cause: TransitionCause | null; occurredAt: Date | null };

@Injectable()
export class DeviceNotificationsService {
  private readonly hydraHostEnv: string;

  constructor(
    private readonly notifications: NotificationPublisherService,
    private readonly deviceNotificationsRepo: DeviceNotificationsRepository,
    private readonly configService: ConfigService,
    @Inject(PLUGIN_EVENT_BUS)
    private readonly eventBus: PluginEventBus,
    @Logger(DeviceNotificationsService.name)
    private readonly logger: LoggerService,
  ) {
    // HH_ENV is unset on self-hosted BOSS — default (not getOrThrow) so boot can't crash; non-'prod' skips managed notifications.
    this.hydraHostEnv = this.configService.get<string>('HH_ENV') ?? 'local';
  }

  async handleStatusTransitionNotification(
    statusTransition: StatusTransitionType,
    deviceId: string,
    context: TransitionContext = { cause: null, occurredAt: null },
  ) {
    if (this.hydraHostEnv !== 'prod') {
      return;
    }
    if (context.cause?.revert) {
      return;
    }

    switch (statusTransition) {
      case StatusTransitionType.InventorySuccess:
        return this.sendDeviceInInventoryNotification(deviceId, context);
      case StatusTransitionType.ProvisionSuccess:
        return this.sendDeviceProvisionSuccessNotification(deviceId);
      case StatusTransitionType.FailedStatus:
        return this.handleDeviceFailure(deviceId, context);
      default:
        return;
    }
  }

  async sendDeviceInInventoryNotification(
    deviceId: string,
    context: TransitionContext = { cause: null, occurredAt: null },
  ) {
    const deviceAndSupplier = await this.deviceNotificationsRepo.getDeviceWithSupplierAndDeployment(deviceId);

    const supplier = deviceAndSupplier?.device.supplier;
    const deployment = deviceAndSupplier?.device.deployments[0];

    if (!supplier || deployment) {
      return;
    }

    const primaryIp = this.getPrimaryIp(deviceAndSupplier);
    const deviceName = deviceAndSupplier.device.name;

    await this.notifySupplierMembers(deviceAndSupplier, {
      type: 'supplier.device.inventory',
      idempotencyKey: this.inventoryIdempotencyKey(deviceAndSupplier.deviceId, context),
      title: 'Device in inventory',
      body: `${deviceName} (${primaryIp}) is in inventory for ${supplier.name}.`,
      href: `/dcim/servers/${deviceAndSupplier.deviceId}/settings`,
      details: [
        { label: 'Device', value: deviceName },
        { label: 'Primary IP', value: primaryIp },
        { label: 'Supplier', value: supplier.name },
      ],
    });
  }

  async sendDeviceProvisionSuccessNotification(deviceId: string) {
    const deviceAndSupplier = await this.deviceNotificationsRepo.getDeviceWithSupplierAndDeployment(deviceId);

    const supplier = deviceAndSupplier?.device.supplier;
    const deployment = deviceAndSupplier?.device.deployments[0];

    if (!supplier || !deployment) {
      return;
    }

    if (this.isReprovision(deployment)) {
      return;
    }

    const reservationType = this.determineReservationType(deployment, supplier);
    const primaryIp = this.getPrimaryIp(deviceAndSupplier);
    const deviceName = deviceAndSupplier.device.name;

    await this.notifySupplierMembers(deviceAndSupplier, {
      type: 'supplier.device.provisioned',
      idempotencyKey: `supplier-provisioned:${deviceAndSupplier.deviceId}:${deployment.id}`,
      title: 'Device provisioned',
      body: `${deviceName} (${primaryIp}) finished provisioning for ${supplier.name}. Reservation: ${reservationType}.`,
      href: '/dcim/servers',
      details: [
        { label: 'Device', value: deviceName },
        { label: 'Primary IP', value: primaryIp },
        { label: 'Supplier', value: supplier.name },
        { label: 'Reservation', value: reservationType },
      ],
    });
  }

  async handleDeviceFailure(
    deviceId: string,
    { cause, occurredAt }: TransitionContext = { cause: null, occurredAt: null },
  ) {
    try {
      const deviceAndSupplier = await this.deviceNotificationsRepo.getDeviceWithSupplierAndDeployment(deviceId);

      if (!deviceAndSupplier) {
        this.logger.warn(`Device not found for ID: ${deviceId}`);
        return;
      }

      // Qualify creates a real open deployment on a role=null host. Tickets are for
      // customer-facing Server failures; commissioning stays role=null until Acknowledge.
      const role = deviceAndSupplier.device.role;
      if (role !== DeviceRole.Server) {
        this.logger.log(`Skipping device.failed for ${deviceId} — role is ${role ?? 'null'}, not Server`);
        return;
      }

      const activeDeployment = deviceAndSupplier.device.deployments[0] ?? null;
      const primaryIp = this.getPrimaryIp(deviceAndSupplier);

      // Attribution comes only from the cause stamped at write time; without one (or if the lookup fails) the event
      // still goes out as status_failed rather than guessing from mutable device state.
      const failureJob = cause
        ? await this.deviceNotificationsRepo.getFailureJob(cause.jobId).catch((error: unknown) => {
            this.logger.warn(
              `Could not resolve failure job ${cause.jobId} for device ${deviceId}; emitting status_failed: ${getErrorMessage(error)}`,
            );
            return null;
          })
        : null;

      this.eventBus.emit('device.failed', {
        deviceId,
        deviceName: deviceAndSupplier.device.name,
        primaryIp: primaryIp === 'N/A' ? null : primaryIp,
        failureClass: failureJob ? this.mapJobTypeToFailureClass(failureJob.jobType) : 'status_failed',
        lifecycleJobId: failureJob?.isLifecycle && cause ? cause.jobId : null,
        errorSummary: failureJob?.error ? failureJob.error.slice(0, 300) : null,
        occurredAt: occurredAt ?? new Date(),
        deployment: activeDeployment
          ? {
              id: activeDeployment.id,
              customerOrganizationId: activeDeployment.customerId,
              operatingSystemName: activeDeployment.baseLayer?.name ?? null,
              deployer: {
                email: activeDeployment.deployer.email,
                firstName: activeDeployment.deployer.firstName,
                lastName: activeDeployment.deployer.lastName,
              },
            }
          : null,
      });

      this.logger.log(`Emitted device.failed for device: ${deviceId}`);
    } catch (error) {
      this.logger.error(`Failed to handle device failure for device ${deviceId}`, getErrorMessage(error));
    }
  }

  private mapJobTypeToFailureClass(
    jobType: JobType,
  ): 'provision_failed' | 'deprovision_failed' | 'commission_failed' | 'status_failed' {
    switch (jobType) {
      case JobType.Provision:
      case JobType.Reprovision:
        return 'provision_failed';
      case JobType.Deprovision:
        return 'deprovision_failed';
      case JobType.Commission:
        return 'commission_failed';
      case JobType.Reboot:
      case JobType.PowerOn:
      case JobType.PowerOff:
      case JobType.Interrupted:
      case JobType.Decommission:
      case JobType.InventoryCollection:
      case JobType.Benchmarks:
      case JobType.InferenceBenchmarks:
      case JobType.Enrichment:
      case JobType.GpuValidation:
        return 'status_failed';
      default: {
        // Compile error here means a new JobType needs a failure class.
        const unhandled: never = jobType;
        return unhandled;
      }
    }
  }

  private determineReservationType(
    deployment: Deployment,
    supplier: SupplierWithMembersAndUsers,
  ): 'Self-Provisioned' | 'Customer Rental' {
    return deployment.customerId === supplier.id ? 'Self-Provisioned' : 'Customer Rental';
  }

  private async notifySupplierMembers(
    deviceAndSupplier: DeviceWithSupplierAndDeployment,
    input: {
      type: string;
      idempotencyKey: string;
      title: string;
      body: string;
      href: string;
      details: readonly PluginNotificationDetail[];
    },
  ): Promise<void> {
    const supplier = deviceAndSupplier.device.supplier;
    const userIds = [...new Set(supplier.members.map((membership) => membership.user.id).filter(Boolean))];
    if (userIds.length === 0) return;
    await this.notifications.publish({
      ...input,
      userIds,
      organizationId: supplier.id,
      threadKey: `supplier-device:${deviceAndSupplier.deviceId}`,
      channels: { inApp: true, email: true },
    });
  }

  // One key per entry into inventory: a device that cycles back is notified again, while a queue retry of the same
  // transition reuses its key. Never fall back to Date.now(), which would mint a new key on every retry.
  private inventoryIdempotencyKey(deviceId: string, { cause, occurredAt }: TransitionContext): string {
    const occurrence = cause?.jobId ?? occurredAt?.toISOString();
    if (occurrence) return `supplier-inventory:${deviceId}:${occurrence}`;
    // Only jobs queued before cause/occurredAt existed reach this; they keep the per-device key.
    this.logger.warn(
      `Inventory transition for device ${deviceId} has no cause or occurredAt; using the per-device key`,
    );
    return `supplier-inventory:${deviceId}`;
  }

  private getPrimaryIp(deviceAndSupplier: DeviceWithSupplierAndDeployment): string {
    return deviceAndSupplier.primaryIp4 ?? deviceAndSupplier.primaryIp6 ?? 'N/A';
  }

  private isReprovision(deployment: DeviceWithSupplierAndDeployment['device']['deployments'][number]): boolean {
    return (
      deployment.lifecycleActions &&
      deployment.lifecycleActions.length > 0 &&
      deployment.lifecycleActions[0].actionType === DeploymentLifecycleActionType.Reprovision
    );
  }
}
