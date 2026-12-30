import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { contract } from '@repo/api-client';
import type { Server } from 'http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrganizationApiKeysController } from '../organization-api-keys.controller';
import { OrganizationApiKeysService } from '../organization-api-keys.service';

describe('GET /organizations/api-keys search validation (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  const listApiKeys = vi.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [OrganizationApiKeysController],
      providers: [{ provide: OrganizationApiKeysService, useValue: { listApiKeys } }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
  });

  beforeEach(() => {
    listApiKeys
      .mockReset()
      .mockResolvedValue({ data: [], meta: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } });
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers 400 for a NUL in search instead of passing it to the database', async () => {
    const response = await request(server).get(`${contract.listApiKeys.path}?search=%00`);

    expect(response.status).toBe(400);
    expect(listApiKeys).not.toHaveBeenCalled();
  });

  it('still serves an ordinary search', async () => {
    const response = await request(server).get(contract.listApiKeys.path).query({ search: 'ci key' });

    expect(response.status).toBe(200);
    expect(listApiKeys).toHaveBeenCalledWith(expect.objectContaining({ search: 'ci key' }));
  });
});
