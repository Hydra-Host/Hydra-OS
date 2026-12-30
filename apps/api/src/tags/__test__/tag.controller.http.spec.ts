import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { contract } from '@repo/api-client';
import { TagObjectType } from '@repo/database';
import type { Server } from 'http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TagController } from '../tag.controller';
import { TagService } from '../tag.service';

const TAG_ID = '11111111-1111-4111-8111-111111111111';
const IFACE_ID = '22222222-2222-4222-8222-222222222222';

function unassignPath(objectType: string, objectId: string) {
  return contract.unassignTag.path
    .replace(':id', TAG_ID)
    .replace(':objectType', objectType)
    .replace(':objectId', objectId);
}

describe('tag assignment routes (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  const unassign = vi.fn();
  const assign = vi.fn();
  const filterOptions = vi.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [TagController],
      providers: [{ provide: TagService, useValue: { assign, unassign, filterOptions } }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
  });

  beforeEach(() => {
    unassign.mockReset().mockResolvedValue(undefined);
    filterOptions.mockReset().mockResolvedValue([]);
    assign.mockReset().mockResolvedValue({ tagId: TAG_ID, objectType: TagObjectType.INTERFACE, objectId: IFACE_ID });
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /tags/filter-options reaches the filter options instead of the :id route', async () => {
    const response = await request(server).get(contract.listTagFilterOptions.path).query({ objectType: 'INTERFACE' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual([]);
    expect(filterOptions).toHaveBeenCalledWith(TagObjectType.INTERFACE);
  });

  it('GET /tags/filter-options requires an object type', async () => {
    const response = await request(server).get(contract.listTagFilterOptions.path);

    expect(response.status).toBe(400);
    expect(filterOptions).not.toHaveBeenCalled();
  });

  it('DELETE /tags/:id/assignments/:objectType/:objectId reads the target from the path and answers 204', async () => {
    const response = await request(server).delete(unassignPath('INTERFACE', IFACE_ID)).send({});

    expect(response.status).toBe(204);
    expect(unassign).toHaveBeenCalledWith(TAG_ID, { objectType: TagObjectType.INTERFACE, objectId: IFACE_ID });
  });

  it('rejects an unknown object type before reaching the service', async () => {
    const response = await request(server).delete(unassignPath('SITE', IFACE_ID)).send({});

    expect(response.status).toBe(400);
    expect(unassign).not.toHaveBeenCalled();
  });

  it('rejects a non-uuid object id before reaching the service', async () => {
    const response = await request(server).delete(unassignPath('INTERFACE', 'not-a-uuid')).send({});

    expect(response.status).toBe(400);
    expect(unassign).not.toHaveBeenCalled();
  });

  it('POST /tags/:id/assignments validates the body and answers 201', async () => {
    const response = await request(server)
      .post(contract.assignTag.path.replace(':id', TAG_ID))
      .send({ objectType: 'INTERFACE', objectId: IFACE_ID });

    expect(response.status).toBe(201);
    expect(assign).toHaveBeenCalledWith(TAG_ID, { objectType: TagObjectType.INTERFACE, objectId: IFACE_ID });
  });
});
