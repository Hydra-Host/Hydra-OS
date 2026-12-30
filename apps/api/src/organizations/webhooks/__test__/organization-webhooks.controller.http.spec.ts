import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { contract } from '@repo/api-client';
import type { Server } from 'http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrganizationWebhooksController } from '../organization-webhooks.controller';
import { OrganizationWebhooksService } from '../organization-webhooks.service';

const WEBHOOK_ID = '11111111-1111-4111-8111-111111111111';
const PADDED_ENDPOINT = '  https://hooks.example.com/h  ';
const ENDPOINT = 'https://hooks.example.com/h';

describe('organization webhook routes (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  const createWebhook = vi.fn();
  const updateWebhook = vi.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [OrganizationWebhooksController],
      providers: [{ provide: OrganizationWebhooksService, useValue: { createWebhook, updateWebhook } }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
  });

  beforeEach(() => {
    const webhook = {
      id: WEBHOOK_ID,
      endpoint: ENDPOINT,
      description: null,
      events: ['DEVICE_LISTING_CREATED'],
      isActive: true,
      createdAt: new Date(),
      updatedAt: null,
    };
    createWebhook.mockReset().mockResolvedValue({ ...webhook, secret: 's3cr3t' });
    updateWebhook.mockReset().mockResolvedValue(webhook);
  });

  afterAll(async () => {
    await app.close();
  });

  it('POST hands the service the endpoint without surrounding spaces', async () => {
    const response = await request(server)
      .post(contract.createWebhook.path)
      .send({ endpoint: PADDED_ENDPOINT, events: ['DEVICE_LISTING_CREATED'] });

    expect(response.status).toBe(201);
    expect(createWebhook).toHaveBeenCalledWith(expect.objectContaining({ endpoint: ENDPOINT }));
  });

  it('PATCH hands the service the endpoint without surrounding spaces', async () => {
    const response = await request(server)
      .patch(contract.updateWebhook.path.replace(':webhookId', WEBHOOK_ID))
      .send({ endpoint: PADDED_ENDPOINT, events: ['DEVICE_LISTING_CREATED'] });

    expect(response.status).toBe(200);
    expect(updateWebhook).toHaveBeenCalledWith(WEBHOOK_ID, expect.objectContaining({ endpoint: ENDPOINT }));
  });
});
