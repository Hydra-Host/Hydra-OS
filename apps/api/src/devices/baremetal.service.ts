import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ActiveRecordRegistry } from '@repo/active-record';
import {
  type CommissionServerRequest,
  type IpxeBuildTarget,
  type OperatorServer,
  type OperatorServersQuerySchema,
  type PowerServerRequest,
  type ProvisionServerRequest,
  type ServerFilterOptions,
  type ServersQuery,
  type UpdateListingRequest,
  type UpdateServerInfoRequest,
} from '@repo/api-client';
import {
  DeviceRole,
  DeviceSecretActorType,
  DeviceSecretKind,
  DeviceSecretPurpose,
  DeviceStatus,
  DeviceTokenRevocationReason,
  JobType,
  ServerLifecycleStatus,
  WebhookEventType,
} from '@repo/database';
import type { PaginatedResult } from '@repo/database/pagination';
import {
  DIAGNOSTIC_LOGS_FILTER_VALUES,
  loadDeviceCoreExtras,
  loadDiagnosticLogStates,
  serverPowerStatusToLegacy,
  ServerSpecHelper,
} from '@repo/device-domain';
import { resolveZoneBuildId } from '@repo/layers';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { CloudInitProcessor, flattenCustomizations } from '@repo/lifecycle/cloud-init';
import { TagAssignmentRepository } from '@repo/tags';
import {
  capitalizeFirstLetter,
  mapStatusToDeploymentStatus,
  mibSizesToGib,
  normalizeArchForArtifact,
  provisionContractTypeWriteRejection,
  TRANSITIONAL_POWER_STATUSES,
} from '@repo/utils';
import { CloudInitTemplatesService } from 'src/cloud-init-templates/cloud-init-templates.service';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { DeviceAggregate } from 'src/common/device.types';
import { ensureError, getErrorMessage } from 'src/common/error-utils';
import { softDeleteDeviceNetworkAndSecrets } from 'src/common/ipam/soft-delete-device-network';
import { DeviceSecretService, SecretStorageUnavailableError } from 'src/device-secret/device-secret.service';
import { DeviceCoreUpdateEffects } from 'src/device-telemetry/device-core-update-effects.service';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { BaremetalRecord, DEVICE_STATUS_ALL_OPTION } from 'src/devices/baremetal.record';
import { loadCustomizationCatalog } from 'src/devices/device-customization-catalog';
import { InventoryService } from 'src/inventory/inventory.service';
import { LifecycleService } from 'src/lifecycle/lifecycle.service';
import { LoggerService } from 'src/logger/logger.service';
import { OrganizationsService } from 'src/organizations/organizations.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ProvisionValidatorService } from 'src/provision/processors';
import { validateTeeRequest } from 'src/provision/tee-intent';
import { AgentRevokeService } from 'src/zctrl/agent-revoke/agent-revoke.service';
import { LiveOsRepublisher } from 'src/zctrl/device-record/live-os-republisher.service';
import { requireLiveLayerId } from 'src/zctrl/device-record/live-os.reader';
import { DhcpConfigPublisherService } from 'src/zctrl/dhcp/dhcp-config-publisher.service';
import { ZctrlCommissioningService } from 'src/zctrl/lifecycle/commissioning.service';
import { ZctrlInventoryCollectionService } from 'src/zctrl/lifecycle/inventory-collection.service';
import type { z } from 'zod';
import { BaremetalPresenter } from './baremetal.presenter';
import { DeviceLifecycleEvent } from './device-lifecycle.events';

@Injectable()
export class BaremetalService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly zctrlCommissioningService: ZctrlCommissioningService,
    private readonly zctrlInventoryCollectionService: ZctrlInventoryCollectionService,
    private readonly organizationsService: OrganizationsService,
    private readonly inventoryService: InventoryService,
    private readonly contextService: ContextService,
    private readonly lifecycleService: LifecycleService,
    private readonly cloudInitProcessor: CloudInitProcessor,
    private readonly provisionValidator: ProvisionValidatorService,
    private readonly cloudInitTemplatesService: CloudInitTemplatesService,
    private readonly eventEmitter: EventEmitter2,
    private readonly deviceSecretService: DeviceSecretService,
    private readonly dhcpPublisher: DhcpConfigPublisherService,
    private readonly liveOsRepublisher: LiveOsRepublisher,
    private readonly deviceTokensService: DeviceTokensService,
    private readonly tagAssignments: TagAssignmentRepository,
    @Logger(BaremetalService.name) private readonly logger: LoggerService,
    private readonly deviceTelemetrySync: DeviceTelemetrySync,
    private readonly deviceCoreEffects: DeviceCoreUpdateEffects,
    private readonly agentRevoke: AgentRevokeService,
  ) {}

  async listForOperator(query: z.infer<typeof OperatorServersQuerySchema>): Promise<PaginatedResult<OperatorServer>> {
    this.contextService.requireOperatorPermission('admin.servers', 'read');
    return BaremetalRecord.findOperatorServerPage(query);
  }

  async getBaremetalServerById(id: string) {
    const record = await BaremetalRecord.findDetailByDeviceId(id);
    if (!record) {
      throw new NotFoundException('Server not found');
    }
    const [catalog, extras] = await Promise.all([
      loadCustomizationCatalog(this.prisma, record.data, this.logger, `device ${id}`),
      this.coreExtras([id]),
    ]);
    return BaremetalPresenter.toResponse(record.data, extras(id), catalog);
  }

  private coreExtras(deviceIds: string[]) {
    return loadDeviceCoreExtras(ActiveRecordRegistry.client, this.tagAssignments, deviceIds);
  }

  private async present(record: BaremetalRecord) {
    await BaremetalRecord.hydrate([record.data]);
    const extras = await this.coreExtras([record.data.id]);
    return BaremetalPresenter.toResponse(record.data, extras(record.data.id));
  }

  private async resolveDevice(deviceUuid: string): Promise<BaremetalRecord> {
    return BaremetalRecord.findByDeviceIdOrThrow(deviceUuid);
  }

  private async resolveAggregate(deviceUuid: string): Promise<DeviceAggregate> {
    const record = await this.resolveDevice(deviceUuid);
    return record.data;
  }

  private async findDeviceWithRequiredZone(deviceId: string): Promise<{ record: BaremetalRecord; zoneId: string }> {
    const record = await BaremetalRecord.findByDeviceIdOrThrow(deviceId);
    const { zoneId } = record.data;
    if (!zoneId) {
      throw new BadRequestException('Device is not assigned to a zone');
    }
    return { record, zoneId };
  }

  async getBaremetalServersPaginated(query: ServersQuery) {
    const result = await BaremetalRecord.findPaginated(query, { decommissioned: query.decommissioned ?? false });
    const [extras, logStates] = await Promise.all([
      this.coreExtras(result.data.map((aggregate) => aggregate.id)),
      loadDiagnosticLogStates(
        result.data.map((aggregate) => aggregate.id),
        this.contextService.organizationId,
      ),
    ]);
    const devices = result.data.map((aggregate) =>
      BaremetalPresenter.toResponse(aggregate, extras(aggregate.id), undefined, logStates.get(aggregate.id) ?? null),
    );
    return { data: devices, meta: result.meta };
  }

  async getServerFilterOptions(organizationId: string, role?: string): Promise<ServerFilterOptions> {
    this.contextService.requirePermission('device', 'read');
    const organization = await this.organizationsService.getOrganization({ id: organizationId });
    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    const raw = await BaremetalRecord.getServerFilterOptionsRaw(organizationId, role);

    const sorted = (xs: string[]) => [...xs].sort((a, b) => a.localeCompare(b));
    const sortedNumbers = (xs: number[]) => [...xs].sort((a, b) => a - b);

    // Status options come from statusTuples, derived like admin servers so the dropdown matches the Status column.
    const statuses = new Set<string>();
    for (const tuple of raw.statusTuples) {
      const label = deriveStatusLabel(tuple);
      if (label) statuses.add(label);
    }

    return {
      gpuCounts: sortedNumbers(raw.gpuCounts),
      gpuModels: sorted(raw.gpuModels),
      memorySizes: sortedNumbers(mibSizesToGib(raw.memorySizes)),
      // Fleet Stage (Device.status) — enum-derived so the dropdown can't drift
      // from the schema. Leading `All` clears the list's default ACTIVE filter.
      deviceStatuses: [
        DEVICE_STATUS_ALL_OPTION,
        ...Object.values(DeviceStatus).map((v) => capitalizeFirstLetter(v.toLowerCase())),
      ],
      statuses: sorted([...statuses]),
      // No 'Unknown': a device with no completed health run reads null, and the health filter has no null bucket.
      healthStates: ['Healthy', 'Unhealthy'],
      diagnosticLogStates: [...DIAGNOSTIC_LOGS_FILTER_VALUES],
    };
  }

  async commissionDiscoveredServer(commissionDTO: CommissionServerRequest) {
    this.contextService.requirePermission('device', 'create');
    const { record, zoneId } = await this.findDeviceWithRequiredZone(commissionDTO.id);
    const device = record.data;

    // Sealed secret is the sole BMC-cred source at dispatch (fail closed, never plaintext); skipIfLivePresent keeps retries idempotent — rotation goes via the BMC Secrets UI, not re-commission.
    try {
      await this.deviceSecretService.write(
        device.id,
        DeviceSecretPurpose.BMC,
        DeviceSecretKind.USER,
        { user: commissionDTO.ipmiLogin, pass: commissionDTO.ipmiPassword },
        this.contextService.userId,
        { skipIfLivePresent: true },
      );
    } catch (error) {
      if (error instanceof SecretStorageUnavailableError) {
        throw new BadRequestException(
          `Cannot commission device ${device.id}: its zone is not enrolled for secret storage, so BMC ` +
            `credentials cannot be sealed. Enroll the zone before commissioning. (${error.message})`,
        );
      }
      throw error;
    }

    const jobId = crypto.randomUUID();
    await BaremetalRecord.createCommissionJob(commissionDTO, jobId);

    return this.zctrlCommissioningService.commissionDevice(device.id, jobId, {}, zoneId);
  }

  async collectInventory(deviceId: string): Promise<{ jobId: string }> {
    this.contextService.requirePermission('device', 'update');
    const { zoneId } = await this.findDeviceWithRequiredZone(deviceId);
    return this.zctrlInventoryCollectionService.startInventoryCollection(deviceId, zoneId);
  }

  async powerServer(deviceId: string, action: PowerServerRequest['action']): Promise<{ jobId: string }> {
    this.contextService.requirePermission('device', 'power-control');
    const { record } = await this.findDeviceWithRequiredZone(deviceId);
    const { lifecycleStatus, powerStatus, deployments } = record.data.server;

    // a queued deployment leaves the server in inventory, and only the deployment routes enforce its lock
    const activeDeployment = ServerSpecHelper.activeDeployment(deployments);
    if (activeDeployment) {
      throw new BadRequestException(
        `Device power control is unavailable while deployment ${activeDeployment.id} is active; use the deployment power controls instead`,
      );
    }
    if (lifecycleStatus !== ServerLifecycleStatus.INVENTORY) {
      throw new BadRequestException(
        'Device power control is only available for inventory servers; use the deployment power controls instead',
      );
    }
    // same guard as the deployment power routes: the lifecycle layer refuses only while a device-lock saga is live in the zone controller queue
    if (TRANSITIONAL_POWER_STATUSES.includes(serverPowerStatusToLegacy(powerStatus) ?? '')) {
      throw new BadRequestException('Cannot issue power commands: a power state transition is already in progress');
    }

    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `Power ${action} requested for server ${deviceId} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );

    const request = {
      deviceId,
      userId: this.contextService.userId,
      organizationId: this.contextService.organizationId,
      source: this.contextService.requestSource,
    };
    const job =
      action === 'cycle'
        ? await this.lifecycleService.requestReboot(request)
        : await this.lifecycleService.requestPowerControl({ operation: action, ...request });
    return { jobId: job.data.id };
  }

  async updateListing(deviceUuid: string, updateFields: UpdateListingRequest) {
    const record = await BaremetalRecord.findByDeviceIdOrThrow(deviceUuid);
    record.updateListing(updateFields);
    await record.save();

    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `Device listing ${record.data.id} updated (price/listing fields) | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );

    await this.inventoryService.tryTriggerListingEvent(WebhookEventType.DEVICE_LISTING_UPDATED, record.data.id);

    return this.present(record);
  }

  async updateNickname(deviceUuid: string, nickname: string) {
    const record = await this.resolveDevice(deviceUuid);
    record.updateNickname(nickname);
    await record.save();
    return this.present(record);
  }

  async updateServerToDecommissioned(deviceUuid: string) {
    BaremetalRecord.requireAction('decommission');
    const aggregate = await this.resolveAggregate(deviceUuid);

    try {
      BaremetalService.assertDecommissionable(aggregate);

      const now = new Date();
      const zoneId = await this.prisma.$transaction(async (tx) => {
        const record = await BaremetalRecord.findByDeviceIdOrThrow(aggregate.id, { tx });
        BaremetalService.assertDecommissionable(record.data);
        record.decommission();
        await record.save({ tx });

        await softDeleteDeviceNetworkAndSecrets(
          tx,
          this.deviceSecretService,
          aggregate.id,
          { type: DeviceSecretActorType.USER, id: this.contextService.userId },
          'DEVICE_DECOMMISSIONED',
          now,
        );
        return record.data.zoneId;
      });
      this.deviceTelemetrySync.markDirty([aggregate.id]);

      const decommissionNote = `Device ${aggregate.id} decommissioned`;
      if (zoneId) {
        try {
          await this.agentRevoke.revokeDevice({ zoneId, deviceId: aggregate.id, reason: 'decommissioned' });
        } catch (error) {
          this.logger.error(
            `Failed to enqueue agent token revoke for decommissioned device ${aggregate.id}: ${getErrorMessage(error)}`,
            ensureError(error).stack,
          );
        }
      }
      try {
        await this.deviceTokensService.revokeHydraOsLiveTokensForDevice(
          aggregate.id,
          DeviceTokenRevocationReason.MANUAL,
          decommissionNote,
        );
      } catch (error) {
        this.logger.error(
          `Failed to revoke BROKKR_LIVE tokens for decommissioned device ${aggregate.id}: ${getErrorMessage(error)}`,
          ensureError(error).stack,
        );
      }
      try {
        await this.deviceTokensService.revokeDeploymentTokensForDevice(
          aggregate.id,
          DeviceTokenRevocationReason.MANUAL,
          decommissionNote,
        );
      } catch (error) {
        this.logger.error(
          `Failed to revoke DEPLOYMENT_OS tokens for decommissioned device ${aggregate.id}: ${getErrorMessage(error)}`,
          ensureError(error).stack,
        );
      }

      this.eventEmitter.emit(DeviceLifecycleEvent.SoftDeleted, { deviceId: aggregate.id });

      await this.inventoryService.tryTriggerListingEvent(WebhookEventType.DEVICE_LISTING_DECOMMISSIONED, aggregate.id);

      await BaremetalRecord.createJob({
        deviceId: aggregate.id,
        jobType: JobType.Decommission,
        job: this.contextService.buildAuditPayload(),
      });

      return { success: true };
    } catch (error) {
      this.logger.error(`Failed to update device ${deviceUuid} to decommissioned:`, (error as Error).stack);
      throw error;
    }
  }

  private static assertDecommissionable(device: DeviceAggregate): void {
    if (ServerSpecHelper.activeDeployment(device.server?.deployments ?? [])) {
      throw new BadRequestException('Cannot decommission device with an active rental. Please end the rental first.');
    }
    if (ServerSpecHelper.activeReservationInvite(device.server?.serversInReservationInvite ?? [])) {
      throw new BadRequestException(
        'Cannot decommission device with an active reservation invite. Please delete the invite first.',
      );
    }
  }

  async getEcoModeStatus(deviceUuid: string): Promise<boolean> {
    const record = await this.resolveDevice(deviceUuid);
    return record.data.server.ecoMode;
  }

  private async updateEcoMode(deviceId: string, value: boolean) {
    await this.prisma.server.update({ where: { deviceId }, data: { ecoMode: value } });
  }

  async updateServerInfo(deviceUuid: string, updateFields: UpdateServerInfoRequest) {
    this.contextService.requirePermission('device', 'update');
    const record = await this.resolveDevice(deviceUuid);
    // resolve before any write is queued so an unknown slug cannot commit the other fields
    const liveLayerId = updateFields.liveOs ? await requireLiveLayerId(this.prisma, updateFields.liveOs) : null;
    const change = await this.prisma.$transaction(async (tx) => {
      const coreChange = await record.applyCoreUpdate(updateFields, tx);
      if (record.isDirty) await record.save({ tx });
      return coreChange;
    });

    const promises: Promise<any>[] = [];

    if (updateFields.ecoMode !== undefined) {
      promises.push(this.updateEcoMode(record.data.id, updateFields.ecoMode));
    }

    if (updateFields.ipxeBuildTarget !== undefined) {
      promises.push(this.updateIpxeBuildTarget(record.data.id, updateFields.ipxeBuildTarget));
    }

    if (updateFields.liveOs !== undefined) {
      promises.push(this.updateLiveOs(record.data.id, liveLayerId));
    }

    try {
      await Promise.all(promises);
    } catch (error) {
      this.logger.error(`Failed to update device info for device ${deviceUuid}:`, (error as Error).stack);
      throw error;
    }
    this.deviceCoreEffects.applied(change);

    // ipxeBuildTarget feeds the per-reservation DHCP atom — republish eagerly so the zone controller
    // serves the new bootfile immediately instead of waiting for the reconcile cron.
    if (updateFields.ipxeBuildTarget !== undefined) {
      await this.dhcpPublisher.republishForDevice(record.data.id);
    }

    if (updateFields.liveOs !== undefined) {
      const audit = this.contextService.buildAuditPayload();
      this.logger.log(
        `Live OS for server ${record.data.id} set to ${updateFields.liveOs ?? 'zone default'} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
      );
      await this.liveOsRepublisher.enqueue({ level: 'device', deviceId: record.data.id });
    }
  }

  private async updateIpxeBuildTarget(deviceId: string, value: IpxeBuildTarget | null) {
    await this.prisma.server.update({ where: { deviceId }, data: { ipxeBuildTarget: value } });
  }

  private async updateLiveOs(deviceId: string, liveLayerId: string | null) {
    await this.prisma.server.update({ where: { deviceId }, data: { liveLayerId } });
  }

  async provisionServer(deviceUuid: string, body: ProvisionServerRequest) {
    this.contextService.requirePermission('inventory', 'create');
    const record = await this.resolveDevice(deviceUuid);
    const userId = this.contextService.userId;
    const organizationId = this.contextService.organizationId;

    if (body.diskLayouts) {
      this.provisionValidator.validateDiskLayouts(body.diskLayouts, 'provision');
      this.provisionValidator.validateDiskGroupHomogeneity(body.diskLayouts, record.data.storageDrives ?? []);
      this.provisionValidator.validateDiskGroupSizeLimits(body.diskLayouts, record.data.storageDrives ?? []);
    }
    if (body.operatingSystem) {
      this.provisionValidator.validateIpxeRequirements(body.operatingSystem, body.ipxeUrl);
    }

    const hw = ServerSpecHelper.hardwareSummary(record.data);
    const customizations = flattenCustomizations(body.customizations);

    validateTeeRequest({ tee: body.tee, operatingSystemSlug: body.operatingSystem, customizations }, record.data);

    const buildId = await resolveZoneBuildId(this.prisma, record.data.zoneId, {
      strict: true,
      Exception: BadRequestException,
    });
    await this.provisionValidator.validateCustomizations(
      customizations,
      hw.gpuModel,
      ServerSpecHelper.teeCapable(record.data),
      body.operatingSystem,
      normalizeArchForArtifact(hw.architecture),
      buildId,
    );

    const cloudInitContent = await this.cloudInitTemplatesService.resolveAndSave(body);
    const processedCloudInit = this.cloudInitProcessor.process(cloudInitContent);

    const contractTypeRejection = provisionContractTypeWriteRejection({
      contractType: body.contractType,
      isInterruptible: body.isInterruptible,
    });
    if (contractTypeRejection) {
      throw new BadRequestException(contractTypeRejection);
    }

    return this.lifecycleService.requestProvision({
      deviceId: record.data.id,
      userId,
      organizationId,
      deploymentName: body.deploymentName,
      operatingSystemSlug: body.operatingSystem,
      sshKeyIds: body.sshKeyIds,
      diskLayouts: body.diskLayouts,
      projectId: body.projectId,
      cloudInit: processedCloudInit,
      ipxeUrl: body.ipxeUrl ?? null,
      customizations,
      tee: body.tee ?? false,
      passwordHash: null,
      source: this.contextService.requestSource,
      internalProvision: true,
      isInterruptible: false,
    });
  }
}

// Displayed Status label for filter options; mirrors ServerSpecHelper.status so dropdowns match the Status column.
function deriveStatusLabel(tuple: {
  rawStatus: string | null;
  deviceRole: DeviceRole | null;
  hasActiveDeployment: boolean;
}): string {
  const raw = tuple.rawStatus ?? '';
  if (tuple.hasActiveDeployment) {
    return capitalizeFirstLetter(mapStatusToDeploymentStatus(raw));
  }
  return capitalizeFirstLetter(raw);
}
