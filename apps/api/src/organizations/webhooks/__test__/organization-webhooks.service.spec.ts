import { ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';
import { OrganizationMembershipRole, WebhookEventType } from '@repo/database';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContextService } from '../../../common/context/context.service';
import type { EventLogService } from '../../../event-log/event-log.service';
import type { PrismaClient } from '../../../prisma/prisma.client';
import { HUB_HOST_WEBHOOK_MESSAGE } from '../../../webhook/hub-hostnames';
import type { WebhookDeliveryService } from '../../../webhook/webhook-delivery.service';
import type { WebhookService } from '../../../webhook/webhook.service';
import type { CreateWebhookDTO, UpdateWebhookDTO } from '../../../webhook/webhook.types';
import { OrganizationWebhooksService } from '../organization-webhooks.service';

vi.mock('src/webhook/webhook.types', async (importOriginal) => ({
  ...(await importOriginal<typeof import('src/webhook/webhook.types')>()),
  assertSafeDeliveryUrl: vi.fn().mockResolvedValue({ address: '93.184.216.34', family: 4 }),
}));

const { Admin, Member } = OrganizationMembershipRole;

function build(callerRole: OrganizationMembershipRole) {
  const create = vi.fn().mockResolvedValue({
    id: 'wh-1',
    endpoint: 'https://example.com/hook',
    description: null,
    events: [],
    isActive: true,
    createdAt: new Date(),
    secret: 's',
  });
  const update = vi.fn().mockResolvedValue({
    id: 'wh-1',
    endpoint: 'https://example.com/hook',
    description: null,
    events: [],
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const remove = vi.fn().mockResolvedValue(undefined);
  const findOne = vi
    .fn()
    .mockResolvedValue({ id: 'wh-1', organizationId: 'org-1', isActive: false, webhookId: 'wh-1' });
  const retryDelivery = vi.fn().mockResolvedValue({ success: true });
  const getDeliveryDetails = vi.fn().mockResolvedValue({ webhookId: 'wh-1' });
  const findAllByOrganization = vi.fn().mockResolvedValue([]);
  const getDeliveries = vi.fn().mockResolvedValue([]);

  const ctx = {
    role: callerRole,
    organizationId: 'org-1',
    requestId: 'req-1',
    requirePermission: vi.fn((resource: string, action: string) => {
      if (callerRole === Member && action !== 'read') {
        throw new ForbiddenException(`missing permission ${resource}:${action}`);
      }
    }),
    actorFields: vi.fn().mockReturnValue({
      actorType: 'UI',
      actorId: 'u-1',
      actorLabel: 'admin@example.com',
      apiKeyId: null,
      apiKeyLabel: null,
    }),
    requestFields: vi.fn().mockReturnValue({ method: null, path: null, ipAddress: null, userAgent: null }),
    finalizeIntents: vi.fn(),
  } as unknown as ContextService;

  const eventLog = { recordInTransaction: vi.fn() } as unknown as EventLogService;
  const prisma = {
    $transaction: vi.fn((fn: (tx: unknown) => unknown) => fn({})),
  } as unknown as PrismaClient;

  const webhookService = { create, update, remove, findOne, findAllByOrganization } as unknown as WebhookService;
  const webhookDeliveryService = {
    retryDelivery,
    getDeliveryDetails,
    getDeliveries,
  } as unknown as WebhookDeliveryService;

  const service = new OrganizationWebhooksService(ctx, webhookService, webhookDeliveryService, eventLog, prisma);
  return {
    service,
    create,
    update,
    remove,
    retryDelivery,
    findOne,
    getDeliveryDetails,
    findAllByOrganization,
    getDeliveries,
  };
}

const createDto = { endpoint: 'https://example.com/hook', events: [] } as unknown as CreateWebhookDTO;
const updateDto = {
  endpoint: 'https://example.com/hook',
  events: [],
  isActive: true,
} as unknown as UpdateWebhookDTO;

describe('OrganizationWebhooksService role enforcement', () => {
  it('rejects a Member creating a webhook', async () => {
    const { service, create } = build(Member);
    await expect(service.createWebhook(createDto)).rejects.toBeInstanceOf(ForbiddenException);
    expect(create).not.toHaveBeenCalled();
  });

  it('allows an Admin creating a webhook', async () => {
    const { service, create } = build(Admin);
    await expect(service.createWebhook(createDto)).resolves.toBeDefined();
    expect(create).toHaveBeenCalled();
  });

  it('rejects a Member updating a webhook', async () => {
    const { service, update } = build(Member);
    await expect(service.updateWebhook('wh-1', updateDto)).rejects.toBeInstanceOf(ForbiddenException);
    expect(update).not.toHaveBeenCalled();
  });

  it('allows an Admin updating a webhook', async () => {
    const { service, update } = build(Admin);
    await expect(service.updateWebhook('wh-1', updateDto)).resolves.toBeDefined();
    expect(update).toHaveBeenCalled();
  });

  it('rejects a Member deleting a webhook', async () => {
    const { service, remove } = build(Member);
    await expect(service.deleteWebhook('wh-1')).rejects.toBeInstanceOf(ForbiddenException);
    expect(remove).not.toHaveBeenCalled();
  });

  it('allows an Admin deleting a webhook', async () => {
    const { service, remove } = build(Admin);
    await service.deleteWebhook('wh-1');
    expect(remove).toHaveBeenCalled();
  });

  it('rejects a Member retrying a delivery', async () => {
    const { service, retryDelivery } = build(Member);
    await expect(service.retryDelivery('del-1')).rejects.toBeInstanceOf(ForbiddenException);
    expect(retryDelivery).not.toHaveBeenCalled();
  });

  it('allows an Admin retrying a delivery', async () => {
    const { service, retryDelivery } = build(Admin);
    await expect(service.retryDelivery('del-1')).resolves.toBeDefined();
    expect(retryDelivery).toHaveBeenCalled();
  });
});

describe('OrganizationWebhooksService organization scoping', () => {
  it('looks up webhooks and deliveries inside the caller organization', async () => {
    const { service, findOne, getDeliveryDetails } = build(Admin);
    await service.getWebhook('wh-1');
    await service.updateWebhook('wh-1', updateDto);
    await service.deleteWebhook('wh-1');
    await service.retryDelivery('del-1');
    expect(findOne.mock.calls).toEqual([
      ['wh-1', 'org-1'],
      ['wh-1', 'org-1'],
      ['wh-1', 'org-1'],
      ['wh-1', 'org-1'],
    ]);
    expect(getDeliveryDetails).toHaveBeenCalledWith('del-1', 'org-1');
  });

  it("answers another organization's webhook with not found and changes nothing", async () => {
    const { service, findOne, getDeliveryDetails, update, remove, retryDelivery } = build(Admin);
    findOne.mockRejectedValue(new NotFoundException('Webhook not found'));
    getDeliveryDetails.mockRejectedValue(new NotFoundException('Delivery not found'));
    await expect(service.getWebhook('wh-2')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.updateWebhook('wh-2', updateDto)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.deleteWebhook('wh-2')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.retryDelivery('del-2')).rejects.toBeInstanceOf(NotFoundException);
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(retryDelivery).not.toHaveBeenCalled();
  });
});

describe('OrganizationWebhooksService hub host refusal', () => {
  const hubDto: CreateWebhookDTO = { ...createDto, endpoint: 'https://api.hub.example/hook' };
  const hubUpdateDto: UpdateWebhookDTO = { ...updateDto, endpoint: 'https://api.hub.example/hook' };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('rejects a webhook that targets a host name of the hub on create', async () => {
    vi.stubEnv('BASE_URL', 'https://api.hub.example');
    const { service, create } = build(Admin);
    const error = await service.createWebhook(hubDto).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HttpException);
    expect(error).toMatchObject({ status: 422, message: HUB_HOST_WEBHOOK_MESSAGE });
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a change of the endpoint to a host name of the hub on update', async () => {
    vi.stubEnv('BASE_URL', 'https://api.hub.example');
    const { service, update, findOne } = build(Admin);
    findOne.mockResolvedValue({ id: 'wh-1', isActive: true, endpoint: 'https://example.com/hook' });
    const error = await service.updateWebhook('wh-1', hubUpdateDto).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HttpException);
    expect(error).toMatchObject({ status: 422, message: HUB_HOST_WEBHOOK_MESSAGE });
    expect(update).not.toHaveBeenCalled();
  });

  it('updates a webhook whose stored endpoint is a host name of the hub when the endpoint is unchanged', async () => {
    vi.stubEnv('BASE_URL', 'https://api.hub.example');
    const { service, update, findOne } = build(Admin);
    findOne.mockResolvedValue({ id: 'wh-1', isActive: true, endpoint: hubUpdateDto.endpoint });
    await expect(service.updateWebhook('wh-1', { ...hubUpdateDto, isActive: false })).resolves.toBeDefined();
    expect(update).toHaveBeenCalled();
  });

  it('answers a missing webhook with not found before the hub host check on update', async () => {
    vi.stubEnv('BASE_URL', 'https://api.hub.example');
    const { service, update, findOne } = build(Admin);
    findOne.mockRejectedValue(new NotFoundException('Webhook not found'));
    await expect(service.updateWebhook('wh-9', hubUpdateDto)).rejects.toBeInstanceOf(NotFoundException);
    expect(update).not.toHaveBeenCalled();
  });
});

const webhookRow = (
  id: string,
  endpoint: string,
  createdAt: string,
  isActive: boolean,
  description: string | null = null,
) => ({
  id,
  endpoint,
  description,
  events: [],
  isActive,
  createdAt: new Date(createdAt),
  updatedAt: new Date(createdAt),
});

const deliveryRow = (
  id: string,
  createdAt: string,
  status: string,
  { httpStatus = 200, delivered = true }: { httpStatus?: number | null; delivered?: boolean } = {},
) => ({
  id,
  webhookId: 'wh-1',
  webhook: { endpoint: 'https://example.com/hook' },
  eventType: WebhookEventType.DEVICE_LISTING_CREATED,
  payload: {},
  status,
  httpStatus,
  responseBody: null,
  attempts: 1,
  errorMessage: null,
  createdAt: new Date(createdAt),
  deliveredAt: delivered ? new Date(createdAt) : null,
});

describe('OrganizationWebhooksService list sorting', () => {
  const rows = [
    webhookRow('wh-c', 'https://c.example.com/hook', '2026-03-01T00:00:00Z', false),
    webhookRow('wh-b', 'https://b.example.com/hook', '2026-02-01T00:00:00Z', true),
    webhookRow('wh-a', 'https://a.example.com/hook', '2026-01-01T00:00:00Z', true),
  ];

  it('orders webhooks by endpoint in the requested direction', async () => {
    const { service, findAllByOrganization } = build(Admin);
    findAllByOrganization.mockResolvedValue(rows);

    const asc = await service.getWebhooks({ sort: 'endpoint:asc' });
    const desc = await service.getWebhooks({ sort: 'endpoint:desc' });

    expect(asc.data.map((w) => w.id)).toEqual(['wh-a', 'wh-b', 'wh-c']);
    expect(desc.data.map((w) => w.id)).toEqual(['wh-c', 'wh-b', 'wh-a']);
  });

  it('orders webhooks by isActive in the requested direction', async () => {
    const { service, findAllByOrganization } = build(Admin);
    findAllByOrganization.mockResolvedValue(rows);

    const asc = await service.getWebhooks({ sort: 'isActive:asc' });
    const desc = await service.getWebhooks({ sort: 'isActive:desc' });

    expect(asc.data.map((w) => w.isActive)).toEqual([false, true, true]);
    expect(desc.data.map((w) => w.isActive)).toEqual([true, true, false]);
  });

  it('keeps webhooks newest first without a sort and for an unknown sort field', async () => {
    const { service, findAllByOrganization } = build(Admin);
    findAllByOrganization.mockResolvedValue([rows[1], rows[2], rows[0]]);

    const unsorted = await service.getWebhooks({});
    const unknown = await service.getWebhooks({ sort: 'secret:asc' });

    expect(unsorted.data.map((w) => w.id)).toEqual(['wh-c', 'wh-b', 'wh-a']);
    expect(unknown.data.map((w) => w.id)).toEqual(['wh-c', 'wh-b', 'wh-a']);
  });

  it('keeps webhooks without a description last whichever direction it is sorted', async () => {
    const { service, findAllByOrganization } = build(Admin);
    findAllByOrganization.mockResolvedValue([
      webhookRow('wh-c', 'https://c.example.com/hook', '2026-03-01T00:00:00Z', true),
      webhookRow('wh-b', 'https://b.example.com/hook', '2026-02-01T00:00:00Z', true, 'billing events'),
      webhookRow('wh-a', 'https://a.example.com/hook', '2026-01-01T00:00:00Z', true, 'audit events'),
    ]);

    const asc = await service.getWebhooks({ sort: 'description:asc' });
    const desc = await service.getWebhooks({ sort: 'description:desc' });

    expect(asc.data.map((w) => w.id)).toEqual(['wh-a', 'wh-b', 'wh-c']);
    expect(desc.data.map((w) => w.id)).toEqual(['wh-b', 'wh-a', 'wh-c']);
  });

  it('orders deliveries by status in the requested direction', async () => {
    const { service, getDeliveries } = build(Admin);
    getDeliveries.mockResolvedValue([
      deliveryRow('del-c', '2026-03-01T00:00:00Z', 'SUCCESS'),
      deliveryRow('del-b', '2026-02-01T00:00:00Z', 'PENDING'),
      deliveryRow('del-a', '2026-01-01T00:00:00Z', 'FAILED'),
    ]);

    const asc = await service.getWebhookDeliveries({ sort: 'status:asc' });
    const desc = await service.getWebhookDeliveries({ sort: 'status:desc' });

    expect(asc.data.map((d) => d.status)).toEqual(['FAILED', 'PENDING', 'SUCCESS']);
    expect(desc.data.map((d) => d.status)).toEqual(['SUCCESS', 'PENDING', 'FAILED']);
  });

  it('keeps an undelivered row last whichever direction the timestamp is sorted', async () => {
    const { service, getDeliveries } = build(Admin);
    getDeliveries.mockResolvedValue([
      deliveryRow('del-pending', '2026-03-01T00:00:00Z', 'PENDING', { httpStatus: null, delivered: false }),
      deliveryRow('del-b', '2026-02-01T00:00:00Z', 'SUCCESS'),
      deliveryRow('del-a', '2026-01-01T00:00:00Z', 'SUCCESS'),
    ]);

    const asc = await service.getWebhookDeliveries({ sort: 'deliveredAt:asc' });
    const desc = await service.getWebhookDeliveries({ sort: 'deliveredAt:desc' });
    const codeDesc = await service.getWebhookDeliveries({ sort: 'statusCode:desc' });

    expect(asc.data.map((d) => d.id)).toEqual(['del-a', 'del-b', 'del-pending']);
    expect(desc.data.map((d) => d.id)).toEqual(['del-b', 'del-a', 'del-pending']);
    expect(codeDesc.data.map((d) => d.id)).toEqual(['del-b', 'del-a', 'del-pending']);
  });

  it('keeps deliveries newest first without a sort', async () => {
    const { service, getDeliveries } = build(Admin);
    getDeliveries.mockResolvedValue([
      deliveryRow('del-b', '2026-02-01T00:00:00Z', 'PENDING'),
      deliveryRow('del-a', '2026-01-01T00:00:00Z', 'FAILED'),
      deliveryRow('del-c', '2026-03-01T00:00:00Z', 'SUCCESS'),
    ]);

    const result = await service.getWebhookDeliveries({});

    expect(result.data.map((d) => d.id)).toEqual(['del-c', 'del-b', 'del-a']);
  });
});

describe('OrganizationWebhooksService list search', () => {
  const createdAt = new Date('2026-01-01T00:00:00Z');
  const webhook = (id: string, endpoint: string, description: string | null) => ({
    id,
    endpoint,
    description,
    events: ['DEVICE_LISTING_UPDATED'],
    isActive: true,
    createdAt,
    updatedAt: createdAt,
  });

  function withWebhooks() {
    const built = build(Member);
    built.findAllByOrganization.mockResolvedValue([
      webhook('wh-a', 'https://search-alpha.example.com/hook', null),
      webhook('wh-b', 'https://search-beta.example.com/hook', 'Billing Sync'),
    ]);
    return built;
  }

  it('lists every webhook when there is no search', async () => {
    const { service } = withWebhooks();
    const result = await service.getWebhooks({});
    expect(result.data.map((w) => w.id)).toEqual(['wh-a', 'wh-b']);
  });

  it('keeps only webhooks whose endpoint contains the search text', async () => {
    const { service } = withWebhooks();
    const result = await service.getWebhooks({ search: 'SEARCH-ALPHA' });
    expect(result.data.map((w) => w.id)).toEqual(['wh-a']);
    expect(result.meta.totalItems).toBe(1);
  });

  it('matches the description too', async () => {
    const { service } = withWebhooks();
    const result = await service.getWebhooks({ search: 'billing' });
    expect(result.data.map((w) => w.id)).toEqual(['wh-b']);
  });

  it('returns no rows for a search that matches nothing', async () => {
    const { service } = withWebhooks();
    const result = await service.getWebhooks({ search: 'zzz-no-such-endpoint' });
    expect(result.data).toEqual([]);
    expect(result.meta.totalItems).toBe(0);
  });
});

describe('OrganizationWebhooksService deliveries sort', () => {
  const delivery = (id: string, endpoint: string, createdAt: string) => ({
    id,
    webhookId: `wh-${id}`,
    webhook: { endpoint },
    eventType: 'DEVICE_LISTING_UPDATED',
    payload: {},
    status: 'FAILED',
    httpStatus: null,
    responseBody: null,
    attempts: 1,
    errorMessage: null,
    createdAt: new Date(createdAt),
    deliveredAt: null,
  });

  // The repository returns newest first, so an ascending sort must reorder the rows.
  function withDeliveries() {
    const built = build(Member);
    built.getDeliveries.mockResolvedValue([
      delivery('d3', 'https://sort-beta.invalid/hook', '2026-11-06T10:57:14Z'),
      delivery('d2', 'https://sort-alpha.invalid/hook', '2026-11-06T10:57:13Z'),
      delivery('d1', 'https://sort-alpha.invalid/hook', '2026-11-06T10:54:28Z'),
    ]);
    return built;
  }

  it('lists the oldest delivery first for sort=createdAt:asc', async () => {
    const { service } = withDeliveries();
    const result = await service.getWebhookDeliveries({ sort: 'createdAt:asc' });
    expect(result.data.map((d) => d.id)).toEqual(['d1', 'd2', 'd3']);
  });

  it('lists the newest delivery first for sort=createdAt:desc', async () => {
    const { service } = withDeliveries();
    const result = await service.getWebhookDeliveries({ sort: 'createdAt:desc' });
    expect(result.data.map((d) => d.id)).toEqual(['d3', 'd2', 'd1']);
  });

  it('lists the newest delivery first when no sort is given', async () => {
    const { service } = withDeliveries();
    const result = await service.getWebhookDeliveries({});
    expect(result.data.map((d) => d.id)).toEqual(['d3', 'd2', 'd1']);
  });
});
