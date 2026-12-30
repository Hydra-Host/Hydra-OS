import type { INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { contract } from '@repo/api-client';
import { isMutatingPermission, permissionKey } from '@repo/auth/rbac';
import type { Server } from 'http';
import { AUDIT_ACTION_KEY, type AuditActionOptions } from 'src/event-log/audit-action.decorator';
import { MAIN_APP_PERMISSIONS } from 'src/permissions/permissions.constants';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrganizationServiceUsersController } from '../organization-service-users.controller';
import { SERVICE_USER_EVENTS, SERVICE_USER_MANAGE_INTENT } from '../organization-service-users.events';
import { OrganizationServiceUsersService } from '../organization-service-users.service';

const SERVICE_USER_ID = '11111111-1111-4111-8111-111111111111';
const API_KEY_ID = '22222222-2222-4222-8222-222222222222';
const DAY = 24 * 60 * 60 * 1000;

const mintPath = contract.mintServiceUserApiKey.path.replace(':serviceUserId', SERVICE_USER_ID);

describe('organization service-user routes (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  const service = {
    listServiceUsers: vi.fn(),
    createServiceUser: vi.fn(),
    disableServiceUser: vi.fn(),
    enableServiceUser: vi.fn(),
    removeServiceUser: vi.fn(),
    mintServiceUserApiKey: vi.fn(),
    revokeServiceUserApiKey: vi.fn(),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [OrganizationServiceUsersController],
      providers: [{ provide: OrganizationServiceUsersService, useValue: service }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
  });

  beforeEach(() => {
    const serviceUser = {
      id: SERVICE_USER_ID,
      name: 'ci-runner',
      role: 'Member',
      roleId: 'role-member',
      disabled: false,
      canEnable: false,
      createdAt: new Date(),
      apiKeys: [],
    };
    service.createServiceUser.mockReset().mockResolvedValue(serviceUser);
    service.disableServiceUser.mockReset().mockResolvedValue({ ...serviceUser, disabled: true, canEnable: true });
    service.enableServiceUser.mockReset().mockResolvedValue(serviceUser);
    service.removeServiceUser.mockReset().mockResolvedValue(undefined);
    service.mintServiceUserApiKey.mockReset().mockResolvedValue({
      id: API_KEY_ID,
      name: 'ci',
      start: 'brk_ab',
      expiresAt: null,
      createdAt: new Date(),
      lastRequest: null,
      key: 'brk_secret',
      permissions: ['device:read'],
    });
    service.revokeServiceUserApiKey.mockReset().mockResolvedValue(undefined);
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers 400 for an empty scope without reaching the service', async () => {
    const response = await request(server).post(mintPath).send({ name: 'ci', expiresIn: DAY, permissions: [] });

    expect(response.status).toBe(400);
    expect(service.mintServiceUserApiKey).not.toHaveBeenCalled();
  });

  it('answers 400 for an expiry outside the API key bounds', async () => {
    const response = await request(server)
      .post(mintPath)
      .send({ name: 'ci', expiresIn: 400 * DAY, permissions: ['device:read'] });

    expect(response.status).toBe(400);
    expect(service.mintServiceUserApiKey).not.toHaveBeenCalled();
  });

  it('mints with the service user from the path and answers 201', async () => {
    const body = { name: 'ci', expiresIn: DAY, permissions: ['device:read'] };
    const response = await request(server).post(mintPath).send(body);

    expect(response.status).toBe(201);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(service.mintServiceUserApiKey).toHaveBeenCalledWith(SERVICE_USER_ID, body);
  });

  it('creates from the name and role only, ignoring an organization in the body', async () => {
    const response = await request(server)
      .post(contract.createServiceUser.path)
      .send({ name: 'ci-runner', roleId: 'role-member', organizationId: 'org-elsewhere' });

    expect(response.status).toBe(201);
    expect(service.createServiceUser).toHaveBeenCalledWith({ name: 'ci-runner', roleId: 'role-member' });
  });

  it('disables without a body', async () => {
    const response = await request(server).post(
      contract.disableServiceUser.path.replace(':serviceUserId', SERVICE_USER_ID),
    );

    expect(response.status).toBe(200);
    expect(service.disableServiceUser).toHaveBeenCalledWith(SERVICE_USER_ID);
  });

  it('enables without a body', async () => {
    const response = await request(server).post(
      contract.enableServiceUser.path.replace(':serviceUserId', SERVICE_USER_ID),
    );

    expect(response.status).toBe(200);
    expect(service.enableServiceUser).toHaveBeenCalledWith(SERVICE_USER_ID);
  });

  it('removes and answers 204', async () => {
    const response = await request(server).delete(
      contract.removeServiceUser.path.replace(':serviceUserId', SERVICE_USER_ID),
    );

    expect(response.status).toBe(204);
    expect(service.removeServiceUser).toHaveBeenCalledWith(SERVICE_USER_ID);
  });

  it('revokes and answers 204', async () => {
    const response = await request(server).delete(
      contract.revokeServiceUserApiKey.path.replace(':serviceUserId', SERVICE_USER_ID).replace(':apiKeyId', API_KEY_ID),
    );

    expect(response.status).toBe(204);
    expect(service.revokeServiceUserApiKey).toHaveBeenCalledWith(SERVICE_USER_ID, API_KEY_ID);
  });
});

describe('audited service-user handlers', () => {
  const handlers = [
    {
      name: 'createServiceUser',
      handler: OrganizationServiceUsersController.prototype.createServiceUser,
      actionKey: SERVICE_USER_EVENTS.created.actionKey,
    },
    {
      name: 'disableServiceUser',
      handler: OrganizationServiceUsersController.prototype.disableServiceUser,
      actionKey: SERVICE_USER_EVENTS.disabled.actionKey,
    },
    {
      name: 'enableServiceUser',
      handler: OrganizationServiceUsersController.prototype.enableServiceUser,
      actionKey: SERVICE_USER_EVENTS.enabled.actionKey,
    },
    {
      name: 'removeServiceUser',
      handler: OrganizationServiceUsersController.prototype.removeServiceUser,
      actionKey: SERVICE_USER_EVENTS.removed.actionKey,
    },
    {
      name: 'mintServiceUserApiKey',
      handler: OrganizationServiceUsersController.prototype.mintServiceUserApiKey,
      actionKey: SERVICE_USER_EVENTS.keyMinted.actionKey,
    },
    {
      name: 'revokeServiceUserApiKey',
      handler: OrganizationServiceUsersController.prototype.revokeServiceUserApiKey,
      actionKey: SERVICE_USER_EVENTS.keyRevoked.actionKey,
    },
  ];

  it.each(handlers)('gives $name a fallback intent the catalog classifies as mutating', ({ handler, actionKey }) => {
    const options = new Reflector().get<AuditActionOptions | undefined>(AUDIT_ACTION_KEY, handler);

    expect(options).toMatchObject({ actionKey, ...SERVICE_USER_MANAGE_INTENT });
    expect(
      isMutatingPermission(MAIN_APP_PERMISSIONS, permissionKey(options?.resource ?? '', options?.action ?? '')),
    ).toBe(true);
  });
});
