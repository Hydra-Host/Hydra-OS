// Proves DELETE /organizations/webhooks/:webhookId answers 204 for the bodyless request curl and most clients send,
// and still accepts the literal {} body the generated clients send.

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { contract } from '@repo/api-client';
import type { Server } from 'http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrganizationWebhooksController } from '../organization-webhooks.controller';
import { OrganizationWebhooksService } from '../organization-webhooks.service';

const WEBHOOK_ID = '33333333-3333-4333-8333-333333333333';
const deletePath = contract.deleteWebhook.path.replace(':webhookId', WEBHOOK_ID);

describe('delete webhook (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  const deleteWebhook = vi.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [OrganizationWebhooksController],
      providers: [{ provide: OrganizationWebhooksService, useValue: { deleteWebhook } }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
  });

  beforeEach(() => {
    deleteWebhook.mockReset().mockResolvedValue(undefined);
  });

  afterAll(async () => {
    await app.close();
  });

  it('deletes the webhook when the request carries no body at all', async () => {
    const response = await request(server).delete(deletePath);

    expect(response.status).toBe(204);
    expect(deleteWebhook).toHaveBeenCalledWith(WEBHOOK_ID);
  });

  it('deletes the webhook when the request carries an empty JSON body', async () => {
    const response = await request(server).delete(deletePath).send({});

    expect(response.status).toBe(204);
    expect(deleteWebhook).toHaveBeenCalledWith(WEBHOOK_ID);
  });
});
