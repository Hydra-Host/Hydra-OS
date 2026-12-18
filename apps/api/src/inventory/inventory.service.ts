import { InventoryVisibilityFilterRegistry } from '@hydrahost/plugin-sdk';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  GPU_TYPE_VALUES,
  type DeviceCategory,
  type DeviceStockStatus,
  type InventoryListing,
  type ProvisionRequest,
  type Region,
} from '@repo/api-client';
import { LayerKind, WebhookEventType } from '@repo/database';
import { paginateArray, type PaginationQuery } from '@repo/database/pagination';
import { ServerSpecHelper } from '@repo/device-domain';
import { LayerRecord, resolveZoneBuildId, type CustomizationCatalog } from '@repo/layers';
import { CloudInitProcessor, flattenCustomizations } from '@repo/lifecycle/cloud-init';
import { normalizeArchForArtifact, provisionContractTypeWriteRejection } from '@repo/utils';
import { CloudInitTemplatesService } from 'src/cloud-init-templates/cloud-init-templates.service';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { loadCustomizationCatalog } from 'src/devices/device-customization-catalog';
import { LifecycleService } from 'src/lifecycle/lifecycle.service';
import type { ProvisionRequest as EngineProvisionRequest } from 'src/lifecycle/operations/provision.operation';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { assertTeeAllowed, isTeeRequested } from 'src/provision/assert-tee-allowed';
import { ProvisionValidatorService } from 'src/provision/processors';
import { WebhookDeliveryService } from 'src/webhook/webhook-delivery.service';
import { WebhookRepository } from 'src/webhook/webhook.repository';
import { WebhookEventDTO } from 'src/webhook/webhook.types';
import { InventoryListingContext, InventoryPresenter } from './inventory.presenter';
import { InventoryAggregate, InventoryRecord } from './inventory.record';

@Injectable()
export class InventoryService {
  constructor(
    private readonly webhookDeliveryService: WebhookDeliveryService,
    private readonly webhookRepo: WebhookRepository,
    private readonly lifecycleService: LifecycleService,
    private readonly contextService: ContextService,
    private readonly prisma: PrismaClient,
    private readonly cloudInitProcessor: CloudInitProcessor,
    private readonly provisionValidator: ProvisionValidatorService,
    private readonly cloudInitTemplatesService: CloudInitTemplatesService,
    @Logger(InventoryService.name) private readonly logger: LoggerService,
  ) {}

  async getListings(filters?: string, page = 1, pageSize = 12) {
    const { categories, statuses, interruptibleReady } = this.parseInventoryFilters(filters);
    const excludedSupplierIds = await this.excludedListedSupplierIds();
    const listCatalog: CustomizationCatalog = { bases: await this.loadBaseLayers(), componentsByBase: {} };

    // One query per category: removeIncorrectGpuListings is a per-category post-filter, so the OR is a union of results.
    const listingsById = new Map<string, InventoryListing>();
    for (const category of categories.length > 0 ? categories : [undefined]) {
      const devices = await InventoryRecord.findListings(category, interruptibleReady, excludedSupplierIds);
      let contexts = devices.map((device) => this.buildContext(device, listCatalog));

      if (statuses.length > 0) {
        contexts = this.filterListingsByStatus(contexts, statuses);
      }

      const listings = this.removeIncorrectGpuListings(
        category,
        contexts.map((ctx) => InventoryPresenter.toResponse(ctx, this.contextService.identity)),
      );
      for (const listing of listings) {
        if (!listingsById.has(listing.id)) listingsById.set(listing.id, listing);
      }
    }

    return paginateArray([...listingsById.values()], { page, pageSize }, { searchableFields: [] });
  }

  async getListingById(deviceId: string): Promise<InventoryListing> {
    const ctx = await this.getListingContext(deviceId);
    return InventoryPresenter.toResponse(ctx, this.contextService.identity);
  }

  private async getListingContext(deviceId: string, withCatalog = true): Promise<InventoryListingContext> {
    const identity = this.contextService.requireIdentity;
    const aggregate = await InventoryRecord.findListableById(deviceId);
    if (!aggregate) {
      throw new NotFoundException('Listing not found');
    }

    const ctx = this.buildContext(aggregate);

    if (!InventoryPresenter.isListable(ctx)) {
      this.logger.warn(`Listing ${deviceId} is not listable`);
      throw new NotFoundException('Listing not found');
    }

    const catalogVisible =
      !aggregate.supplierId ||
      (await InventoryVisibilityFilterRegistry.excludedSupplierIds([aggregate.supplierId])).length === 0;
    if (!InventoryPresenter.isListedOrInvitee(ctx, identity, catalogVisible)) {
      this.logger.warn(`Listing ${deviceId} is not listed-or-invitee for organization ${identity.organizationId}`);
      throw new NotFoundException('Listing not found');
    }

    if (withCatalog) {
      ctx.catalog = await loadCustomizationCatalog(this.prisma, aggregate, this.logger, `listing ${aggregate.id}`);
    }

    return ctx;
  }

  async provisionDirectProvisionDevice(data: ProvisionRequest & { deviceId: string }): Promise<{
    jobId: string | null;
  }> {
    this.contextService.requirePermission('inventory', 'create');
    const identity = this.contextService.requireIdentity;
    const listing = await this.getListingContext(data.deviceId, false);

    this.provisionValidator.validate(data, listing.device.storageDrives ?? []);

    const customizations = flattenCustomizations(data.customizations);
    const hw = ServerSpecHelper.hardwareSummary(listing.device);
    const teeCapable = ServerSpecHelper.teeCapable(listing.device);
    if (isTeeRequested(data.operatingSystem, data.tee, customizations)) {
      assertTeeAllowed(listing.device);
    }
    const buildId = await resolveZoneBuildId(this.prisma, listing.device.zoneId, {
      strict: true,
      Exception: BadRequestException,
    });
    await this.provisionValidator.validateCustomizations(
      customizations,
      hw.gpuModel,
      teeCapable,
      data.operatingSystem,
      normalizeArchForArtifact(hw.architecture),
      buildId,
    );

    const cloudInitContent = await this.cloudInitTemplatesService.resolveAndSave(data);
    const processedCloudInit = this.cloudInitProcessor.process(cloudInitContent);

    const contractTypeRejection = provisionContractTypeWriteRejection({
      contractType: data.contractType,
      isInterruptible: data.isInterruptible,
    });
    if (contractTypeRejection) {
      throw new BadRequestException(contractTypeRejection);
    }
    const isInterruptible = false;

    const request: EngineProvisionRequest = {
      deviceId: listing.device.id,
      userId: this.contextService.userId,
      organizationId: identity.organizationId,
      deploymentName: data.deploymentName,
      operatingSystemSlug: data.operatingSystem,
      sshKeyIds: data.sshKeyIds,
      diskLayouts: data.diskLayouts,
      projectId: data.projectId,
      cloudInit: processedCloudInit,
      ipxeUrl: data.ipxeUrl ?? null,
      customizations,
      tee: data.tee ?? false,
      passwordHash: null,
      source: this.contextService.requestSource,
      internalProvision: false,
      isInterruptible,
    };

    const occupying = InventoryPresenter.activeDeployment(listing);
    const isTakeover = !!occupying && occupying.isInterruptible && occupying.customerId !== identity.organizationId;

    if (isTakeover) {
      throw new BadRequestException(
        'This host is occupied by an interruptible deployment; interruptible takeovers are unavailable until commerce billing is ready',
      );
    }

    const job = await this.lifecycleService.requestProvision(request);
    return { jobId: job.data.id };
  }

  async getRegions(query: PaginationQuery) {
    const regions = await this.prisma.region.findMany({
      orderBy: { name: 'asc' },
      select: { name: true },
    });

    const allRegions: Region[] = regions.map((region) => ({ name: region.name }));
    return paginateArray(allRegions, query, { searchableFields: [], defaultPageSize: 100 });
  }

  async getCategoryPrices(query: PaginationQuery) {
    const prices = await InventoryRecord.getAllCategoryPrices(await this.excludedListedSupplierIds());
    return paginateArray(prices, query, { searchableFields: [], defaultPageSize: 100 });
  }

  async getCategoryAvailability(query: PaginationQuery) {
    const availability = await InventoryRecord.getCategoryAvailability(await this.excludedListedSupplierIds());
    return paginateArray(availability, query, { searchableFields: [], defaultPageSize: 100 });
  }

  private async excludedListedSupplierIds(): Promise<string[]> {
    if (!InventoryVisibilityFilterRegistry.hasFilters()) return [];
    return InventoryVisibilityFilterRegistry.excludedSupplierIds(await InventoryRecord.listedSupplierIds());
  }

  private removeIncorrectGpuListings(category: DeviceCategory | undefined, listings: InventoryListing[]) {
    switch (category) {
      case 'a10':
        return listings.filter((listing) => !listing.specs.gpu.model?.toLowerCase().includes('a100'));
      case 'h200':
        return listings.filter((listing) => !listing.specs.gpu.model?.toLowerCase().includes('gh200'));
      case 'b200':
        return listings.filter((listing) => !listing.specs.gpu.model?.toLowerCase().includes('gb200'));
      case 'b300':
        return listings.filter((listing) => !listing.specs.gpu.model?.toLowerCase().includes('gb300'));
      case 'gb200':
        return listings.filter(
          (listing) =>
            !listing.specs.gpu.model?.toLowerCase().includes('b200') ||
            listing.specs.gpu.model?.toLowerCase().includes('gb200'),
        );
      case 'gb300':
        return listings.filter(
          (listing) =>
            !listing.specs.gpu.model?.toLowerCase().includes('b300') ||
            listing.specs.gpu.model?.toLowerCase().includes('gb300'),
        );
      default:
        return listings;
    }
  }

  private parseInventoryFilters(filters?: string): {
    categories: DeviceCategory[];
    statuses: DeviceStockStatus[];
    interruptibleReady?: boolean;
  } {
    const result: { categories: DeviceCategory[]; statuses: DeviceStockStatus[]; interruptibleReady?: boolean } = {
      categories: [],
      statuses: [],
    };
    if (!filters) return result;

    for (const tuple of filters.split('|')) {
      const parts = tuple.split(':');
      if (parts.length < 3) continue;
      const [field, operator, ...rest] = parts;
      if (operator !== 'eq') continue;
      const value = rest.join(':');

      switch (field) {
        case 'category':
          // getListings runs one listings query per distinct category, so the count is bounded on this public route.
          if (result.categories.some((category) => category === value)) break;
          if (result.categories.length >= GPU_TYPE_VALUES.length) {
            throw new BadRequestException(`At most ${GPU_TYPE_VALUES.length} distinct category filters are allowed`);
          }
          result.categories.push(value as DeviceCategory);
          break;
        case 'status':
          result.statuses.push(value as DeviceStockStatus);
          break;
        case 'interruptibleReady':
          // `false` applies no filter, so OR-ing it with `true` leaves the catalog unfiltered.
          result.interruptibleReady = (result.interruptibleReady ?? true) && value === 'true';
          break;
      }
    }

    return result;
  }

  private buildContext(aggregate: InventoryAggregate, catalog?: CustomizationCatalog): InventoryListingContext {
    const server = aggregate.server;
    return {
      device: aggregate,
      reservationInvites: (server?.serversInReservationInvite ?? []).map((dir) => dir.reservationInvite),
      deployments: server?.deployments ?? [],
      catalog,
    };
  }

  private async loadBaseLayers(): Promise<CustomizationCatalog['bases']> {
    try {
      return await LayerRecord.findLayerSummaries(LayerKind.BASE);
    } catch (error) {
      this.logger.error(`Failed to load base layers for inventory listings: ${getErrorMessage(error)}`);
      return [];
    }
  }

  private filterListingsByStatus(contexts: InventoryListingContext[], statuses: DeviceStockStatus[]) {
    const normalizedStatuses = statuses.map((status) => status.replace(/on\+demand/g, 'on demand'));
    return contexts.filter((ctx) => {
      const stockStatus = InventoryPresenter.stockStatus(ctx);
      return normalizedStatuses.some((status) => status.includes(stockStatus));
    });
  }

  async tryTriggerListingEvent(eventType: WebhookEventType, deviceId: string): Promise<void> {
    try {
      await this.triggerListingEvent(eventType, deviceId);
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      this.logger.error(
        `Failed to trigger webhook for device listing update: ${errorMessage}`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  async triggerListingEvent(eventType: WebhookEventType, deviceId: string): Promise<void> {
    const webhooks = await this.webhookRepo.findMany({
      isActive: true,
      deletedAt: null,
      events: { has: eventType },
    });

    this.logger.log(`Triggering ${eventType} event for ${webhooks.length} webhooks`);

    // Every decommission path tombstones the device before it emits this event, so the lookup
    // must see soft-deleted rows; other events stay live-only.
    const aggregate = await InventoryRecord.findById(deviceId, { includeDeleted: true });
    if (!aggregate) {
      throw new NotFoundException('Listing not found');
    }
    if (aggregate.deletedAt && eventType !== WebhookEventType.DEVICE_LISTING_DECOMMISSIONED) {
      this.logger.debug(`Skipping ${eventType} for decommissioned device ${deviceId}`);
      return;
    }

    const listCatalog: CustomizationCatalog = { bases: await this.loadBaseLayers(), componentsByBase: {} };
    const ctx = this.buildContext(aggregate, listCatalog);

    const eventDto: WebhookEventDTO = {
      eventType,
      // No identity: system-context delivery keeps activeReservationInvite null — emitting it would leak another tenant's org and emails to subscribers.
      data: InventoryPresenter.toResponse(ctx),
      timestamp: new Date(),
    };

    const deliveryPromises = webhooks.map((webhook) =>
      this.webhookDeliveryService.scheduleDelivery(webhook, eventDto).catch((error) => {
        this.logger.error(`Failed to schedule delivery for webhook ${webhook.id}:`, error);
      }),
    );

    await Promise.all(deliveryPromises);
  }
}
