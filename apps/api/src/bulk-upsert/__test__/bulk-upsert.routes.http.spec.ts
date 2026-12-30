// The bulk upsert route through the identity guard and the real resolver over the hub catalog: it writes rows of
// any organization, so only a caller that resolves the operator-scope key passes; an empty body then answers 400.
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { PRISMA_CLIENT, RBAC_CONFIG, RbacResolverService } from '@repo/auth/rbac';
import { OrganizationMembershipRole } from '@repo/database';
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
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BulkUpsertController } from '../bulk-upsert.controller';
import { BulkUpsertService } from '../bulk-upsert.service';

const USER_ID = 'user-1';
const OPERATOR_ORG = 'org-1';
const TENANT_ORG = 'org-2';
const USER_ROW = { banned: false, banExpires: null };
const API_KEY = 'bulk-upsert-key';
const PASSED_THE_GATE = 'Request body is empty: send CSV text';

const systemRoleKeys = (slug: string): string[] =>
  MAIN_APP_SYSTEM_ROLES.find((role) => role.slug === slug)?.permissions ?? [];
const ROLE_KEYS: Record<string, string[]> = {
  owner: systemRoleKeys('owner'),
  admin: systemRoleKeys('admin'),
  'member-with-bulk-upsert': [...systemRoleKeys('member'), 'bulk-upsert:write', 'dcim:create', 'dcim:update'],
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

describe('POST /bulk-upsert/:table (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  let managed: boolean;
  let staff: boolean;
  let roleOf: Record<string, string>;
  let keyRow: { organizationId: string; permissions: string; operatorScopeGranted: boolean; enabled: boolean };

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
      apiKey: { findUnique: vi.fn(async () => keyRow) },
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
        verifyApiKey: vi.fn(async ({ body }: { body: { key: string } }) =>
          body.key === API_KEY
            ? { valid: true, error: null, key: { id: 'key-1', referenceId: USER_ID, name: 'importer' } }
            : { valid: false, error: null, key: null },
        ),
      },
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [BulkUpsertController],
      providers: [
        BulkUpsertService,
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
        { provide: ConfigService, useValue: { get: vi.fn(), getOrThrow: () => 'postgresql://unused.invalid/none' } },
        { provide: 'LoggerServiceBulkUpsertService', useValue: { warn: vi.fn(), error: vi.fn(), log: vi.fn() } },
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
    keyRow = {
      organizationId: OPERATOR_ORG,
      permissions: JSON.stringify({ 'bulk-upsert': ['write'], dcim: ['create', 'update'] }),
      operatorScopeGranted: true,
      enabled: true,
    };
  });

  const upsert = (auth: Record<string, string>) =>
    request(server).post('/api/v1/bulk-upsert/Cable').set(auth).set('Content-Type', 'text/csv').send('');
  const asOrg = (organizationId: string) => ({ cookie: `session=${organizationId}` });
  const withKey = { 'x-api-key': API_KEY };

  async function expectPassesTheGate(auth: Record<string, string>) {
    const response = await upsert(auth).expect(400);
    expect(response.body.message).toBe(PASSED_THE_GATE);
  }

  it('answers 403 to a tenant Owner', async () => {
    await upsert(asOrg(TENANT_ORG)).expect(403);
  });

  it('answers 403 to a tenant custom role that still holds the bulk upsert row', async () => {
    roleOf[TENANT_ORG] = 'member-with-bulk-upsert';

    await upsert(asOrg(TENANT_ORG)).expect(403);
  });

  it('lets the Owner of the instance operator organization through', async () => {
    await expectPassesTheGate(asOrg(OPERATOR_ORG));
  });

  it('lets an operator custom role that holds the keys through', async () => {
    roleOf[OPERATOR_ORG] = 'member-with-bulk-upsert';

    await expectPassesTheGate(asOrg(OPERATOR_ORG));
  });

  it('answers 403 to the Admin system role of the operator organization, which holds no operator-scope key', async () => {
    roleOf[OPERATOR_ORG] = 'admin';

    await upsert(asOrg(OPERATOR_ORG)).expect(403);
  });

  it('lets an API key of the operator organization through', async () => {
    await expectPassesTheGate(withKey);
  });

  it('in the managed edition, lets a staff Owner through', async () => {
    managed = true;
    staff = true;

    await expectPassesTheGate(asOrg(OPERATOR_ORG));
  });

  it('in the managed edition, lets a key of the staff organization with the operator-scope grant through', async () => {
    managed = true;

    await expectPassesTheGate(withKey);
  });

  it('in the managed edition, answers 403 to a staff key without the operator-scope grant', async () => {
    managed = true;
    keyRow.operatorScopeGranted = false;

    await upsert(withKey).expect(403);
  });

  it('in the managed edition, answers 403 to a key of a tenant organization that holds the permission', async () => {
    managed = true;
    keyRow.organizationId = TENANT_ORG;

    await upsert(withKey).expect(403);
  });

  it('in the managed edition, answers 403 to an Owner of the staff organization outside the operator audience', async () => {
    managed = true;

    await upsert(asOrg(OPERATOR_ORG)).expect(403);
  });

  it('answers 401 without authentication', async () => {
    await upsert({}).expect(401);
  });
});
