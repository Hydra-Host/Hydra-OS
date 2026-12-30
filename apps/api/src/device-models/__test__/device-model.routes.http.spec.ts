// Device model routes through the identity guard and the real resolver over the hub catalog:
// the writes are operator-scope, so only the operator audience reaches them; reads stay tenant.
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { PRISMA_CLIENT, RBAC_CONFIG, RbacResolverService } from '@repo/auth/rbac';
import { OrganizationMembershipRole } from '@repo/database';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { randomUUID } from 'crypto';
import type { Server } from 'http';
import { AuthRepository } from 'src/auth/auth.repo';
import { UnifiedIdentityGuard } from 'src/auth/unified-identity.guard';
import { OperatorAudienceService } from 'src/common/authz/operator-audience';
import { OPERATOR_POLICY, type OperatorPolicy } from 'src/common/authz/operator-policy';
import { STAFF_POLICY, type StaffPolicy } from 'src/common/authz/staff-policy';
import { ContextService } from 'src/common/context/context.service';
import { HUB_APP_PERMISSIONS, MAIN_APP_SYSTEM_ROLES } from 'src/permissions/permissions.constants';
import { PrismaClient } from 'src/prisma/prisma.client';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceModelController } from '../device-model.controller';
import { DeviceModelRecord } from '../device-model.record';
import { DeviceModelService } from '../device-model.service';

const USER_ID = 'user-1';
const OPERATOR_ORG = 'org-1';
const TENANT_ORG = 'org-2';
const USER_ROW = { banned: false, banExpires: null };
const MODEL_ID = randomUUID();
const MANUFACTURER_ID = randomUUID();
const ROW = {
  id: MODEL_ID,
  manufacturerId: MANUFACTURER_ID,
  manufacturer: { id: MANUFACTURER_ID, name: 'Dell' },
  model: 'PowerEdge R760',
  slug: 'dell-poweredge-r760',
  formFactor: '2U',
  description: null,
  isFullDepth: true,
  heightU: 2,
  maxPowerW: 1400,
  airflow: null,
  _count: { devices: 0 },
  createdAt: new Date('2026-09-01T00:00:00Z'),
  updatedAt: new Date('2026-09-02T00:00:00Z'),
};

const systemRoleKeys = (slug: string): string[] =>
  MAIN_APP_SYSTEM_ROLES.find((role) => role.slug === slug)?.permissions ?? [];
const ROLE_KEYS: Record<string, string[]> = {
  owner: systemRoleKeys('owner'),
  admin: systemRoleKeys('admin'),
  'member-with-writes': [
    ...systemRoleKeys('member'),
    'device-model:create',
    'device-model:update',
    'device-model:delete',
  ],
};

function memberRow(organizationId: string, roleId: string) {
  const now = new Date();
  return {
    id: `member-${organizationId}`,
    userId: USER_ID,
    organizationId,
    role: OrganizationMembershipRole.Owner,
    assignedRoleId: roleId,
    createdAt: now,
    updatedAt: now,
    user: { id: USER_ID, email: 'user@example.com', ...USER_ROW },
    organization: {
      id: organizationId,
      name: `Org ${organizationId}`,
      slug: organizationId,
      logo: null,
      metadata: null,
      deletedAt: null,
      isInstanceOperator: organizationId === OPERATOR_ORG,
      createdAt: now,
      updatedAt: now,
      members: [],
    },
  };
}

describe('device model routes (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  let managed: boolean;
  let staff: boolean;
  let roleOf: Record<string, string>;
  const telemetry = createDeviceTelemetrySyncMock();

  beforeAll(async () => {
    const operatorPolicy: OperatorPolicy = {
      isInstanceOperator: (org) => !managed && org.isInstanceOperator === true,
    };
    const staffPolicy: StaffPolicy = {
      staffOrganizationId: () => (managed ? OPERATOR_ORG : null),
      isStaff: (candidate) => managed && staff && candidate.memberOrganizationIds.includes(OPERATOR_ORG),
    };

    const rbacPrisma = {
      rolePermission: {
        findMany: vi.fn(async ({ where }: { where: { roleId: string } }) =>
          (ROLE_KEYS[where.roleId] ?? []).map((key) => {
            const [resource, action] = key.split(':');
            return { permission: { resource, action } };
          }),
        ),
      },
    };
    const authClient = {
      api: {
        getSession: vi.fn(async ({ headers }: { headers: { cookie?: string } }) => {
          const organizationId = /session=(org-\d)/.exec(headers.cookie ?? '')?.[1];
          if (!organizationId) return null;
          return {
            session: { activeOrganizationId: organizationId, staffHost: managed && staff },
            user: { id: USER_ID, email: 'user@example.com' },
          };
        }),
      },
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [DeviceModelController],
      providers: [
        DeviceModelService,
        ContextService,
        RbacResolverService,
        { provide: DeviceTelemetrySync, useValue: telemetry },
        { provide: PRISMA_CLIENT, useValue: rbacPrisma },
        { provide: RBAC_CONFIG, useValue: { permissions: HUB_APP_PERMISSIONS, systemRoles: [] } },
        { provide: OPERATOR_POLICY, useValue: operatorPolicy },
        { provide: STAFF_POLICY, useValue: staffPolicy },
        { provide: OperatorAudienceService, useValue: new OperatorAudienceService(operatorPolicy, staffPolicy) },
        { provide: APP_GUARD, useClass: UnifiedIdentityGuard },
        { provide: 'AUTH_CLIENT', useValue: authClient },
        {
          provide: AuthRepository,
          useValue: {
            findOrganizationMember: vi.fn(async (_user: string, org: string) => memberRow(org, roleOf[org] ?? 'owner')),
            findStrictSsoGate: vi.fn().mockResolvedValue(null),
          },
        },
        { provide: PrismaClient, useValue: { user: { findUnique: vi.fn().mockResolvedValue(USER_ROW) } } },
        { provide: ConfigService, useValue: { get: vi.fn() } },
        { provide: 'LoggerServiceUnifiedIdentityGuard', useValue: { warn: vi.fn(), error: vi.fn(), log: vi.fn() } },
      ],
    }).compile();

    const contextService = moduleRef.get(ContextService);
    app = moduleRef.createNestApplication();
    app.use((_req: unknown, _res: unknown, next: () => void) => {
      contextService.run({ requestId: randomUUID(), onStaffHost: managed && staff }, next);
    });
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    managed = false;
    staff = false;
    roleOf = { [OPERATOR_ORG]: 'owner', [TENANT_ORG]: 'owner' };
    telemetry.markModelDirty.mockClear();
    telemetry.deleteModel.mockClear();
    vi.spyOn(DeviceModelRecord, 'listPaginated').mockResolvedValue({
      data: [DeviceModelRecord.fromRow(ROW)],
      meta: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 },
    });
    vi.spyOn(DeviceModelRecord, 'findByIdOrThrow').mockResolvedValue(DeviceModelRecord.fromRow(ROW));
    vi.spyOn(DeviceModelRecord, 'devicesByRole').mockResolvedValue([]);
    vi.spyOn(DeviceModelRecord, 'createOne').mockResolvedValue(DeviceModelRecord.fromRow(ROW));
    vi.spyOn(DeviceModelRecord, 'updateById').mockResolvedValue(DeviceModelRecord.fromRow(ROW));
    vi.spyOn(DeviceModelRecord, 'deleteById').mockResolvedValue();
  });

  afterEach(() => vi.restoreAllMocks());

  const asOrg = (organizationId: string) => ({ cookie: `session=${organizationId}` });

  async function writeStatuses(organizationId: string) {
    const create = await request(server)
      .post('/api/v1/device-models')
      .set(asOrg(organizationId))
      .send({ manufacturerId: MANUFACTURER_ID, model: 'PowerEdge R760' });
    const update = await request(server)
      .patch(`/api/v1/device-models/${MODEL_ID}`)
      .set(asOrg(organizationId))
      .send({ model: 'PowerEdge R770' });
    const remove = await request(server)
      .delete(`/api/v1/device-models/${MODEL_ID}`)
      .set(asOrg(organizationId))
      .send({});
    return { create: create.status, update: update.status, delete: remove.status };
  }

  function expectNoWrites() {
    expect(DeviceModelRecord.createOne).not.toHaveBeenCalled();
    expect(DeviceModelRecord.updateById).not.toHaveBeenCalled();
    expect(DeviceModelRecord.deleteById).not.toHaveBeenCalled();
    expect(telemetry.markModelDirty).not.toHaveBeenCalled();
    expect(telemetry.deleteModel).not.toHaveBeenCalled();
  }

  it('answers 403 to every write of a tenant Owner and leaves the models and their telemetry untouched', async () => {
    expect(await writeStatuses(TENANT_ORG)).toEqual({ create: 403, update: 403, delete: 403 });
    expectNoWrites();
  });

  it('still lets a tenant Owner list and read device models', async () => {
    await request(server).get('/api/v1/device-models').set(asOrg(TENANT_ORG)).expect(200);
    await request(server).get(`/api/v1/device-models/${MODEL_ID}`).set(asOrg(TENANT_ORG)).expect(200);
  });

  it('answers 403 to a tenant custom role that still holds the write rows', async () => {
    roleOf[TENANT_ORG] = 'member-with-writes';

    expect(await writeStatuses(TENANT_ORG)).toEqual({ create: 403, update: 403, delete: 403 });
    expectNoWrites();
  });

  it('lets the Owner of the instance operator organization write and re-marks telemetry', async () => {
    expect(await writeStatuses(OPERATOR_ORG)).toEqual({ create: 201, update: 200, delete: 204 });
    expect(telemetry.markModelDirty).toHaveBeenCalledWith(MODEL_ID);
    expect(telemetry.deleteModel).toHaveBeenCalledWith(MODEL_ID, expect.any(Function));
  });

  it('lets an operator custom role that holds the write keys write', async () => {
    roleOf[OPERATOR_ORG] = 'member-with-writes';

    expect(await writeStatuses(OPERATOR_ORG)).toEqual({ create: 201, update: 200, delete: 204 });
  });

  it('answers 403 to the Admin system role of the operator organization, which holds no operator-scope key', async () => {
    roleOf[OPERATOR_ORG] = 'admin';

    expect(await writeStatuses(OPERATOR_ORG)).toEqual({ create: 403, update: 403, delete: 403 });
  });

  it('in the managed edition, lets a staff Owner write', async () => {
    managed = true;
    staff = true;

    expect(await writeStatuses(OPERATOR_ORG)).toEqual({ create: 201, update: 200, delete: 204 });
  });

  it('in the managed edition, answers 403 to an Owner of the staff organization outside the operator audience', async () => {
    managed = true;

    expect(await writeStatuses(OPERATOR_ORG)).toEqual({ create: 403, update: 403, delete: 403 });
    expectNoWrites();
  });
});
