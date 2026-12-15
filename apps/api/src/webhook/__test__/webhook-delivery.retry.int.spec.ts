// Proves a manual retry inserts a new delivery record and leaves the failed original untouched, against real Postgres.
// HTTP and DNS are stubbed, so no request leaves the process.
import { createPrismaClientOptions, DeliveryStatus, WebhookEventType } from '@repo/database';
import { randomUUID } from 'crypto';
import { AuthType, type IdentityContext } from 'src/auth/identity-context';
import { DesignationOperatorPolicy } from 'src/common/authz/operator-policy';
import { ContextService } from 'src/common/context/context.service';
import { OrganizationWebhooksService } from 'src/organizations/webhooks/organization-webhooks.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebhookDeliveryRepository } from '../webhook-delivery.repository';
import { WebhookDeliveryService } from '../webhook-delivery.service';
import { postWebhook } from '../webhook-post';
import { WebhookRepository } from '../webhook.repository';
import { WebhookService } from '../webhook.service';
import { WebhookHeaders } from '../webhook.types';

vi.mock('dns', () => ({
  promises: {
    resolve4: vi.fn().mockResolvedValue(['93.184.216.34']),
    resolve6: vi.fn().mockRejectedValue(Object.assign(new Error('no AAAA'), { code: 'ENODATA' })),
  },
}));

vi.mock('../webhook-post');

const connectionString = process.env.DATABASE_URL;
const ENDPOINT = 'https://hooks.example.com/hydraos';

describe.skipIf(!connectionString)('manual webhook delivery retry (integration, live DB)', () => {
  let prisma: PrismaClient;
  let contextService: ContextService;
  let orgWebhooks: OrganizationWebhooksService;
  let deliveryRepo: WebhookDeliveryRepository;
  let webhookRepo: WebhookRepository;
  let organizationId: string;
  let webhookId: string;

  const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), verbose: vi.fn() };

  const asOrgAdmin = <T>(fn: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      contextService.run(
        {
          requestId: `req-${randomUUID()}`,
          identity: {
            authType: AuthType.Session,
            role: 'Admin',
            organizationId,
            organization: { id: organizationId },
            permissions: new Set(['webhook:read', 'webhook:update']),
            session: { user: { id: 'u-int-retry', email: 'int@example.com' } },
          } as unknown as IdentityContext,
          method: 'POST',
          path: '/api/v1/organizations/webhooks/deliveries/retry',
          ipAddress: '203.0.113.9',
          userAgent: 'vitest',
        },
        () => {
          fn().then(resolve, reject);
        },
      );
    });

  beforeAll(async () => {
    prisma = new PrismaClient(createPrismaClientOptions({ connectionString: connectionString! }));
    contextService = new ContextService(new DesignationOperatorPolicy());
    webhookRepo = new WebhookRepository(prisma);
    deliveryRepo = new WebhookDeliveryRepository(prisma);
    const webhookService = new WebhookService(webhookRepo, deliveryRepo, logger as never);
    const deliveryService = new WebhookDeliveryService(
      webhookService,
      deliveryRepo,
      webhookRepo,
      { get: () => undefined } as never,
      logger as never,
    );
    orgWebhooks = new OrganizationWebhooksService(contextService, webhookService, deliveryService, {} as never, prisma);

    const org = await prisma.organization.create({
      data: { name: `it-wh-retry-${randomUUID()}`, tenantType: 'SupplyCustomer' },
    });
    organizationId = org.id;
    const webhook = await prisma.webhook.create({
      data: {
        organizationId,
        endpoint: ENDPOINT,
        events: [WebhookEventType.DEVICE_LISTING_UPDATED],
        secret: 's3cr3t',
      },
    });
    webhookId = webhook.id;
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.webhookDelivery.deleteMany({ where: { webhook: { organizationId } } });
    await prisma.webhook.deleteMany({ where: { organizationId } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.$disconnect();
  });

  it('creates a new delivery record per retry and keeps the failed original as history', async () => {
    const original = await prisma.webhookDelivery.create({
      data: {
        webhookId,
        eventType: WebhookEventType.DEVICE_LISTING_UPDATED,
        payload: { eventType: 'DEVICE_LISTING_UPDATED', data: { id: 'listing-1' } },
        idempotencyKey: `retry-${randomUUID()}`,
        status: DeliveryStatus.FAILED,
        httpStatus: 500,
        responseBody: '{"error":"Internal Server Error"}',
        errorMessage: 'HTTP 500: Internal Server Error',
        attempts: 5,
      },
    });
    vi.mocked(postWebhook).mockResolvedValue({ status: 200, statusText: 'OK', data: { ok: true } });

    const first = await asOrgAdmin(() => orgWebhooks.retryDelivery(original.id));
    const second = await asOrgAdmin(() => orgWebhooks.retryDelivery(original.id));

    expect(first.id).not.toBe(original.id);
    expect(second.id).not.toBe(original.id);
    expect(second.id).not.toBe(first.id);
    expect(first).toMatchObject({
      webhookId,
      webhookEndpoint: ENDPOINT,
      eventType: original.eventType,
      payload: original.payload,
      status: DeliveryStatus.RETRYING,
      statusCode: null,
      attemptNumber: 0,
      error: null,
    });

    for (const retry of [first, second]) {
      await vi.waitFor(async () => {
        const row = await prisma.webhookDelivery.findUnique({ where: { id: retry.id } });
        expect(row).toMatchObject({ status: DeliveryStatus.SUCCESS, httpStatus: 200, attempts: 1 });
      });
    }
    const sentDeliveryIds = vi
      .mocked(postWebhook)
      .mock.calls.map(([, request]) => request.headers[WebhookHeaders.DELIVERY]);
    expect(sentDeliveryIds.sort()).toEqual([first.id, second.id].sort());

    expect(await prisma.webhookDelivery.findUnique({ where: { id: original.id } })).toEqual(original);

    const listed = await asOrgAdmin(() => orgWebhooks.getWebhookDeliveries({ page: 1, pageSize: 100 }));
    expect(listed.data.map((d) => [d.id, d.status, d.statusCode]).sort()).toEqual(
      [
        [original.id, DeliveryStatus.FAILED, 500],
        [first.id, DeliveryStatus.SUCCESS, 200],
        [second.id, DeliveryStatus.SUCCESS, 200],
      ].sort(),
    );

    const stats = await webhookRepo.getWebhookStats(organizationId);
    expect(stats.recentDeliveries.map((d) => d.id).sort()).toEqual([original.id, first.id, second.id].sort());
  });
});
