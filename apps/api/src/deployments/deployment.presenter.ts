import { HttpException, HttpStatus } from '@nestjs/common';
import {
  type AppliedLayer,
  AppliedLayerSchema,
  type Deployment as DeploymentResponse,
  INSTALL_JOB_TYPES,
} from '@repo/api-client';
import {
  AdminLifecycleRequest,
  AdminLifecycleRequestStatus,
  AdminLifecycleRequestType,
  DeploymentLifecycleActionType,
  isFabricHold,
  JobType,
  LayerKind,
  LifecycleJobPhase,
  User,
} from '@repo/database';
import { serverPowerStatusToLegacy, ServerSpecHelper } from '@repo/device-domain';
import { type CustomizationCatalog } from '@repo/layers';
import { TERMINAL_PHASES } from '@repo/lifecycle';
import {
  capitalizeFirstLetter,
  compareCustomizationLayers,
  DeviceStatus,
  isLiveOsSlug,
  isRescueEligibleStatus,
  mapStatusToDeploymentStatus,
  RESCUE_ELIGIBLE_STATUSES,
} from '@repo/utils';
import { toJsonRecord } from 'src/common/json-utils';
import { activeMaintenanceNotice } from 'src/lifecycle/maintenance-notice';
import type { DeploymentAggregate } from './types/deployments.types';

type AppliedLayerRow = DeploymentAggregate['deploymentLayers'][number]['layer'];

const CUSTOMER_VISIBLE_LAYER_KINDS: ReadonlySet<string> = new Set(AppliedLayerSchema.shape.kind.options);

function isCustomerVisibleLayer(layer: AppliedLayerRow): layer is AppliedLayerRow & { kind: AppliedLayer['kind'] } {
  return CUSTOMER_VISIBLE_LAYER_KINDS.has(layer.kind);
}

function installKind(jobType: JobType): (typeof INSTALL_JOB_TYPES)[number] | null {
  return INSTALL_JOB_TYPES.find((kind) => kind === jobType) ?? null;
}

export class DeploymentPresenter {
  // A deployment's project is nullable in the schema but `project` is required in the response; callers 404 or skip the rest.
  // Accepts either shape a caller holds: the loaded aggregate, or the bare FK from a record read before the aggregate exists.
  static isPresentable(
    deployment: Pick<DeploymentAggregate, 'deploymentProject'> | { deploymentProjectId: string | null },
  ): boolean {
    return ('deploymentProject' in deployment ? deployment.deploymentProject : deployment.deploymentProjectId) != null;
  }

  /** Requires `isPresentable(aggregate)`. */
  static toResponse(aggregate: DeploymentAggregate, catalog?: CustomizationCatalog): DeploymentResponse {
    if (!aggregate.deploymentProject) {
      const msg = `Deployment ${aggregate.id} has no project`;
      throw new HttpException(msg, HttpStatus.INTERNAL_SERVER_ERROR, { cause: new Error(msg) });
    }
    const device = {
      ...aggregate.server.device,
      server: aggregate.server,
    };
    const sshKeys = aggregate.deploymentKeys.map((key) => ({
      ...key.sshKey,
      user: { firstName: key.sshKey.user.firstName, lastName: key.sshKey.user.lastName },
    }));
    const status = this.resolveStatus(aggregate);
    const specs = ServerSpecHelper.specs(device);
    const power = serverPowerStatusToLegacy(aggregate.server.powerStatus ?? null) ?? 'Unknown';
    const openInstall = this.openInstallKind(aggregate.lifecycleJobs);

    return {
      id: aggregate.id,
      deviceId: device.id,
      location: ServerSpecHelper.region(device),
      status: {
        value: status,
        label:
          openInstall === 'Reprovision' && (status === 'provisioning' || status === 'queued')
            ? DeviceStatus.Reprovisioning
            : this.statusLabel(status),
      },
      lastProvision: this.lastProvision(aggregate.lifecycleJobs),
      maintenance: this.maintenanceNotice(device),
      powerStatus: {
        value: power,
        label: power,
      },
      scheduledInterruptionTime: aggregate.scheduledInterruptionTime?.toISOString() ?? null,
      tags: [],
      role: { slug: device.role ?? '' },
      customer: {
        deviceName: aggregate.nickname,
        organizationId: aggregate.customerId,
        provisionedDate: aggregate.createdAt.toISOString(),
        sshPubKeys: sshKeys.map((k) => k.key).join(','),
        sshPubKeysIds: sshKeys.map((k) => k.id).join(','),
        userId: aggregate.deployer.id,
      },
      networking: {
        ipv4: ServerSpecHelper.ipv4(device),
        privateIpv4: ServerSpecHelper.privateIpv4(device),
        ipv6: ServerSpecHelper.ipv6(device),
        mac: ServerSpecHelper.mac(device),
      },
      sshKeys,
      specs: {
        operating_system: aggregate.baseLayer?.name,
        current_rescue_operating_system_name:
          aggregate.rescueLayer && isLiveOsSlug(aggregate.rescueLayer.slug) ? aggregate.rescueLayer.name : undefined,
        cpu: specs.cpu,
        gpu: specs.gpu,
        memory: specs.memory,
        storage: specs.storage,
      },
      availableBaseLayers: catalog?.bases ?? [],
      availableComponentLayersByBase: catalog?.componentsByBase ?? {},
      appliedLayers: this.appliedLayersToJSON(aggregate),
      storageLayouts: ServerSpecHelper.storageLayouts(device),
      defaultDiskLayouts: ServerSpecHelper.defaultDiskLayouts(device),
      isLocked: aggregate.isLocked,
      isTeeCapable: ServerSpecHelper.isTeeCapable(device),
      teeEnabled: ServerSpecHelper.teeEnabled(device),
      lifecycleActions: aggregate.lifecycleActions.map((action) => ({
        id: action.id,
        actionType: action.actionType,
        performedByName: `${action.user?.firstName ?? ''} ${action.user?.lastName ?? ''}`.trim(),
        performedByEmail: action.user?.email ?? '',
        performedAt: action.performedAt.toISOString(),
        source: action.source,
      })),
      lifecycleRequests: this.lifecycleRequestsToJSON(aggregate),
      project: {
        id: aggregate.deploymentProject.id,
        name: aggregate.deploymentProject.name,
        isDefault: aggregate.deploymentProject.isDefault,
        createdAt: aggregate.deploymentProject.createdAt.toISOString(),
        updatedAt: aggregate.deploymentProject.updatedAt?.toISOString() ?? null,
      },
      deviceDiagnostics: (aggregate.deviceDiagnostics ?? []).map((d) => ({
        id: d.id,
        type: d.type,
        data: d.data as Record<string, unknown> | null,
        acknowledgedAt: d.acknowledgedAt?.toISOString() ?? null,
        completedAt: d.completedAt?.toISOString() ?? null,
        createdAt: d.createdAt.toISOString(),
      })),
      createdAt: aggregate.createdAt.toISOString(),
      updatedAt: aggregate.updatedAt?.toISOString() ?? null,
    };
  }

  private static appliedLayersToJSON(aggregate: DeploymentAggregate): AppliedLayer[] {
    // A custom-iPXE reprovision leaves the previous provision's DeploymentLayer rows in place.
    if (aggregate.customIpxeScript) return [];
    return aggregate.deploymentLayers
      .map(({ layer }) => layer)
      .filter(isCustomerVisibleLayer)
      .sort(
        (a, b) =>
          Number(a.kind === LayerKind.COMPONENT) - Number(b.kind === LayerKind.COMPONENT) ||
          compareCustomizationLayers({ slug: a.layerGroup.slug }, { slug: b.layerGroup.slug }) ||
          a.name.localeCompare(b.name),
      )
      .map((layer) => ({
        slug: layer.slug,
        name: layer.name,
        kind: layer.kind,
        group: { slug: layer.layerGroup.slug, name: layer.layerGroup.name },
      }));
  }

  private static maintenanceNotice(device: {
    maintenance: { message: string | null; expectedEndAt: Date | null }[];
    zone: { maintenanceRecords: { message: string | null; expectedEndAt: Date | null }[] } | null;
  }): DeploymentResponse['maintenance'] {
    const notice = activeMaintenanceNotice(device.maintenance[0] ?? null, device.zone?.maintenanceRecords[0] ?? null);
    if (!notice) return null;
    return {
      scope: notice.scope,
      message: notice.message,
      expectedEndAt: notice.expectedEndAt?.toISOString() ?? null,
    };
  }

  private static statusLabel(status: string): string {
    if (status === 'awaiting_approval') return 'Awaiting approval';
    return capitalizeFirstLetter(status);
  }

  static readonly RESCUE_ELIGIBLE_STATUSES = RESCUE_ELIGIBLE_STATUSES;

  static isRescueModeEligible(aggregate: DeploymentAggregate): boolean {
    return isRescueEligibleStatus(this.resolveStatus(aggregate));
  }

  private static resolveStatus(aggregate: DeploymentAggregate): string {
    const deferred = aggregate.lifecycleJobs.filter((job) => job.phase === LifecycleJobPhase.DEFERRED);
    // A fabric hold waits for the zone's InfiniBand partition, not for anyone's approval.
    if (deferred.some((job) => !isFabricHold(job, aggregate.server.device.zone))) return 'awaiting_approval';
    if (deferred.length > 0) return 'queued';

    const rawStatus = (aggregate.server.lifecycleStatus ?? aggregate.server.device.status ?? '').toString();
    const deviceStatus = rawStatus.toLowerCase();
    // Must use server.updatedAt, not device's: phone-home bumps only the Server row, so the device timestamp would leave a provisioned box stuck showing "queued".
    const statusUpdatedAt = aggregate.server.updatedAt;

    const latestProvisionAction = aggregate.lifecycleActions
      .filter(
        (action) =>
          action.actionType === DeploymentLifecycleActionType.Provision ||
          action.actionType === DeploymentLifecycleActionType.Reprovision,
      )
      .sort((a, b) => b.performedAt.getTime() - a.performedAt.getTime())[0];

    if (
      latestProvisionAction &&
      deviceStatus === 'provisioned' &&
      statusUpdatedAt < latestProvisionAction.performedAt
    ) {
      return 'queued';
    }

    return mapStatusToDeploymentStatus(deviceStatus);
  }

  private static lastProvision(jobs: DeploymentAggregate['lifecycleJobs']): DeploymentResponse['lastProvision'] {
    const completed = jobs
      .filter((job) => job.phase === LifecycleJobPhase.COMPLETED)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    for (const job of completed) {
      const kind = installKind(job.jobType);
      if (kind !== null) return { jobType: kind, finishedAt: job.updatedAt.toISOString() };
    }
    return null;
  }

  private static openInstallKind(jobs: DeploymentAggregate['lifecycleJobs']): 'Provision' | 'Reprovision' | null {
    const open = jobs
      .filter((job) => !TERMINAL_PHASES.has(job.phase))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    for (const job of open) {
      const kind = installKind(job.jobType);
      if (kind !== null) return kind;
    }
    return null;
  }

  static lifecycleRequestsToJSON(aggregate: DeploymentAggregate) {
    const ownerOrgId = aggregate.customerId;
    return aggregate.lifecycleRequests
      .filter((r) => {
        const body = toJsonRecord(r.requestBody);
        return typeof body.organizationId !== 'string' || body.organizationId === ownerOrgId;
      })
      .map((r) => ({
        id: r.id,
        deploymentId: r.deploymentId,
        type: r.type,
        status: r.status,
        requestBody: toJsonRecord(r.requestBody),
        requestedByName: r.requestedBy.name,
        approvedAt: r.approvedAt?.toISOString() ?? null,
        rejectedAt: r.rejectedAt?.toISOString() ?? null,
        executedAt: r.executedAt?.toISOString() ?? null,
        createdAt: r.createdAt.toISOString(),
      }));
  }

  static findLifecycleRequestById(
    aggregate: DeploymentAggregate,
    requestId: string,
  ): (AdminLifecycleRequest & { requestedBy: User }) | null {
    const ownerOrgId = aggregate.customerId;
    return (
      aggregate.lifecycleRequests.find((r) => {
        if (r.id !== requestId) return false;
        const body = toJsonRecord(r.requestBody);
        return typeof body.organizationId !== 'string' || body.organizationId === ownerOrgId;
      }) ?? null
    );
  }

  static getApprovedLifecycleRequestOrThrow(
    aggregate: DeploymentAggregate,
    type: AdminLifecycleRequestType,
  ): AdminLifecycleRequest & { requestedBy: User } {
    const approved = aggregate.lifecycleRequests
      .filter((r) => r.type === type && r.status === AdminLifecycleRequestStatus.APPROVED)
      .sort((a, b) => (b.approvedAt?.getTime() ?? 0) - (a.approvedAt?.getTime() ?? 0));

    if (approved.length === 0) {
      throw new HttpException(
        `${type} requires customer approval. Create a lifecycle request first.`,
        HttpStatus.BAD_REQUEST,
      );
    }

    return approved[0];
  }

  static extractSshKeys(aggregate: DeploymentAggregate) {
    return aggregate.deploymentKeys.map((key) => ({
      ...key.sshKey,
      user: { firstName: key.sshKey.user.firstName, lastName: key.sshKey.user.lastName },
    }));
  }
}
