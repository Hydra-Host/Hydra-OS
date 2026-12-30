// Manufacturer routes through the identity guard and the real resolver over the hub catalog:
// the writes are operator-scope, so only the operator audience reaches them; reads stay tenant.
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { PRISMA_CLIENT, RBAC_CONFIG, RbacResolverService } from '@repo/auth/rbac';
import { OrganizationMembershipRole } from '@repo/database';
import { ManufacturerRecord } from '@repo/global-catalogs';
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
import { ManufacturersController } from '../manufacturers.controller';
import { ManufacturersService } from '../manufacturers.service';

const USER_ID = 'user-1';
const OPERATOR_ORG = 'org-1';
const TENANT_ORG = 'org-2';
const USER_ROW = { banned: false, banExpires: null };
const MANUFACTURER_ID = randomUUID();
const ROW = {
  id: MANUFACTURER_ID,
  name: 'Dell',
  slug: 'dell',
  description: null,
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
    'manufacturer:create',
    'manufacturer:update',
    'manufacturer:delete',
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

describe('manufacturer routes (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  let managed: boolean;
  let staff: boolean;
  let roleOf: Record<string, string>;

  beforeAll(async () => {
    const operatorPolicy: OperatorPolicy = {
      isInstanceOperator: (org) => !managed && org.isInstanceOperator === true,
    };
    const staffPolicy: StaffPolicy = {
      staffOrganizationId: () => (managed ? OPERATOR_ORG : null),
      isStaff: (candidate) => managed && staff && candidate.memberOrganizationIds.includes(OPERATOR_ORG),
    };

    const prisma = {
      user: { findUnique: vi.fn().mockResolvedValue(USER_ROW) },
      deviceModel: { groupBy: vi.fn().mockResolvedValue([]) },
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
      controllers: [ManufacturersController],
      providers: [
        ManufacturersService,
        ContextService,
        RbacResolverService,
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
        { provide: PrismaClient, useValue: prisma },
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
    vi.spyOn(ManufacturerRecord, 'listPaginated').mockResolvedValue({
      data: [ManufacturerRecord.fromRow(ROW)],
      meta: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 },
    });
    vi.spyOn(ManufacturerRecord, 'findByIdOrThrow').mockResolvedValue(ManufacturerRecord.fromRow(ROW));
    vi.spyOn(ManufacturerRecord, 'createOne').mockResolvedValue(ManufacturerRecord.fromRow(ROW));
    vi.spyOn(ManufacturerRecord, 'updateById').mockResolvedValue(ManufacturerRecord.fromRow(ROW));
    vi.spyOn(ManufacturerRecord, 'deleteById').mockResolvedValue(ManufacturerRecord.fromRow(ROW));
  });

  afterEach(() => vi.restoreAllMocks());

  const asOrg = (organizationId: string) => ({ cookie: `session=${organizationId}` });

  async function writeStatuses(organizationId: string) {
    const create = await request(server)
      .post('/api/v1/manufacturers')
      .set(asOrg(organizationId))
      .send({ name: 'Dell' });
    const update = await request(server)
      .patch(`/api/v1/manufacturers/${MANUFACTURER_ID}`)
      .set(asOrg(organizationId))
      .send({ name: 'Dell EMC' });
    const remove = await request(server)
      .delete(`/api/v1/manufacturers/${MANUFACTURER_ID}`)
      .set(asOrg(organizationId))
      .send({});
    return { create: create.status, update: update.status, delete: remove.status };
  }

  function expectNoWrites() {
    expect(ManufacturerRecord.createOne).not.toHaveBeenCalled();
    expect(ManufacturerRecord.updateById).not.toHaveBeenCalled();
    expect(ManufacturerRecord.deleteById).not.toHaveBeenCalled();
  }

  it('answers 403 to every write of a tenant Owner and leaves the catalog untouched', async () => {
    expect(await writeStatuses(TENANT_ORG)).toEqual({ create: 403, update: 403, delete: 403 });
    expectNoWrites();
  });

  it('still lets a tenant Owner list and read manufacturers', async () => {
    await request(server).get('/api/v1/manufacturers').set(asOrg(TENANT_ORG)).expect(200);
    await request(server).get(`/api/v1/manufacturers/${MANUFACTURER_ID}`).set(asOrg(TENANT_ORG)).expect(200);
  });

  it('answers 403 to a tenant custom role that still holds the write rows', async () => {
    roleOf[TENANT_ORG] = 'member-with-writes';

    expect(await writeStatuses(TENANT_ORG)).toEqual({ create: 403, update: 403, delete: 403 });
    expectNoWrites();
  });

  it('lets the Owner of the instance operator organization write', async () => {
    expect(await writeStatuses(OPERATOR_ORG)).toEqual({ create: 201, update: 200, delete: 204 });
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
