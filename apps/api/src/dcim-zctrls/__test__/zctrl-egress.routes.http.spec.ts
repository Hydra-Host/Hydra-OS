import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { ActiveRecordRegistry } from '@repo/active-record';
import { contract } from '@repo/api-client';
import { RbacResolverService } from '@repo/auth/rbac';
import { OrganizationMembershipRole } from '@repo/database';
import { TagAssignmentRepository } from '@repo/tags';
import { randomUUID } from 'crypto';
import type { Server } from 'http';
import { AuthRepository } from 'src/auth/auth.repo';
import { UnifiedIdentityGuard } from 'src/auth/unified-identity.guard';
import { OperatorAudienceService } from 'src/common/authz/operator-audience';
import { OPERATOR_POLICY, type OperatorPolicy } from 'src/common/authz/operator-policy';
import { STAFF_POLICY, type StaffPolicy } from 'src/common/authz/staff-policy';
import { EGRESS_READER_KEY } from 'src/common/bootstrap/seed-operator-automation-key';
import { ContextService } from 'src/common/context/context.service';
import { REDIS_CLIENT } from 'src/common/redis';
import { DeviceCoreUpdateEffects } from 'src/device-telemetry/device-core-update-effects.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ZctrlEgressRow, ZctrlEgressService } from '../zctrl-egress.service';
import { ZctrlsController } from '../zctrls.controller';
import { ZctrlsService } from '../zctrls.service';

const USER_ID = 'user-1';
const OPERATOR_ORG = 'org-1';
const TENANT_ORG = 'org-2';
const USER_ROW = { banned: false, banExpires: null };
const EGRESS_KEY = 'egress-reader-key';
const EGRESS_PERMISSION = 'zctrl-egress:read';

function memberRow(organizationId: string) {
  const now = new Date();
  return {
    id: `member-${organizationId}`,
    userId: USER_ID,
    organizationId,
    role: OrganizationMembershipRole.Admin,
    assignedRoleId: `role-${organizationId}`,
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

const ROWS: ZctrlEgressRow[] = [
  {
    cidr: '198.51.200.7/32',
    kind: 'wan',
    zoneId: 'zone-tenant-b0001',
    zoneName: 'Tenant zone',
    zoneUuidSuffix: 'b0001',
    deviceName: 'bridge-tenant',
  },
  {
    cidr: '63.97.218.0/24',
    kind: 'nat-prefix',
    zoneId: 'zone-operator-0f877',
    zoneName: 'Verizon Richardson',
    zoneUuidSuffix: '0f877',
    deviceName: null,
  },
  {
    cidr: '10.0.0.5/32',
    kind: 'public-interface',
    zoneId: 'zone-operator-0f877',
    zoneName: 'Verizon Richardson',
    zoneUuidSuffix: '0f877',
    deviceName: 'bridge-operator',
  },
];

describe('GET /zctrls/egress (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  let granted: Set<string>;
  let managed: boolean;
  let keyRow: { organizationId: string; permissions: string; operatorScopeGranted: boolean; enabled: boolean };
  let queryRaw: ReturnType<typeof vi.fn>;
  let detailSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    ActiveRecordRegistry.configureForTest({ $queryRaw: vi.fn().mockResolvedValue([]) }, null);
    granted = new Set();
    managed = false;
    queryRaw = vi.fn().mockResolvedValue(ROWS);

    const operatorPolicy: OperatorPolicy = {
      isInstanceOperator: (org) => !managed && org.isInstanceOperator === true,
    };
    const staffPolicy: StaffPolicy = {
      staffOrganizationId: () => (managed ? OPERATOR_ORG : null),
      isStaff: () => false,
    };

    const prisma = {
      user: { findUnique: vi.fn().mockResolvedValue(USER_ROW) },
      apiKey: { findUnique: vi.fn(async () => keyRow) },
      device: { findMany: vi.fn(), findUnique: vi.fn().mockResolvedValue(null), count: vi.fn() },
      $queryRaw: queryRaw,
    };

    const authClient = {
      api: {
        getSession: vi.fn(async ({ headers }: { headers: { cookie?: string } }) => {
          const organizationId = /session=(org-\d)/.exec(headers.cookie ?? '')?.[1];
          if (!organizationId) return null;
          return {
            session: { activeOrganizationId: organizationId },
            user: { id: USER_ID, email: 'user@example.com' },
          };
        }),
        verifyApiKey: vi.fn(async ({ body }: { body: { key: string } }) =>
          body.key === EGRESS_KEY
            ? {
                valid: true,
                error: null,
                key: { id: 'key-1', referenceId: USER_ID, name: 'egress reader (environment)' },
              }
            : { valid: false, error: null, key: null },
        ),
      },
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [ZctrlsController],
      providers: [
        ZctrlsService,
        ZctrlEgressService,
        ContextService,
        { provide: OPERATOR_POLICY, useValue: operatorPolicy },
        { provide: STAFF_POLICY, useValue: staffPolicy },
        { provide: OperatorAudienceService, useValue: new OperatorAudienceService(operatorPolicy, staffPolicy) },
        { provide: APP_GUARD, useClass: UnifiedIdentityGuard },
        { provide: 'AUTH_CLIENT', useValue: authClient },
        {
          provide: AuthRepository,
          useValue: {
            findOrganizationMember: vi.fn(async (_user: string, org: string) => memberRow(org)),
            findStrictSsoGate: vi.fn().mockResolvedValue(null),
          },
        },
        { provide: PrismaClient, useValue: prisma },
        {
          provide: RbacResolverService,
          useValue: {
            resolveEffectivePermissions: vi.fn(
              async (_roleId: string, options?: { operatorAudience?: boolean }) =>
                new Set([...granted].filter((key) => options?.operatorAudience === true || key !== EGRESS_PERMISSION)),
            ),
          },
        },
        { provide: ConfigService, useValue: { get: vi.fn() } },
        { provide: REDIS_CLIENT, useValue: { hgetall: vi.fn().mockResolvedValue({}) } },
        { provide: TagAssignmentRepository, useValue: { tagsByObject: vi.fn().mockResolvedValue(new Map()) } },
        { provide: DeviceCoreUpdateEffects, useValue: { applied: vi.fn() } },
        { provide: 'LoggerServiceZctrlsService', useValue: { warn: vi.fn(), error: vi.fn(), log: vi.fn() } },
        { provide: 'LoggerServiceUnifiedIdentityGuard', useValue: { warn: vi.fn(), error: vi.fn(), log: vi.fn() } },
      ],
    }).compile();

    const contextService = moduleRef.get(ContextService);
    app = moduleRef.createNestApplication();
    app.use((_req: unknown, _res: unknown, next: () => void) => {
      contextService.run({ requestId: randomUUID() }, next);
    });
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
    detailSpy = vi.spyOn(moduleRef.get(ZctrlsService), 'getZctrlById');
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    queryRaw.mockClear();
    detailSpy.mockClear();
    granted.clear();
    granted.add(EGRESS_PERMISSION);
    granted.add('dcim:read');
    managed = false;
    keyRow = {
      organizationId: OPERATOR_ORG,
      permissions: JSON.stringify({ 'zctrl-egress': ['read'] }),
      operatorScopeGranted: EGRESS_READER_KEY.operatorScopeGranted,
      enabled: true,
    };
  });

  const asOrg = (organizationId: string) => ({ cookie: `session=${organizationId}` });

  it('gives the operator the public networks of every organization, merged and sorted', async () => {
    const response = await request(server).get(contract.getZctrlEgress.path).set(asOrg(OPERATOR_ORG));

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      networks: [
        {
          cidr: '63.97.218.0/24',
          kind: 'nat-prefix',
          zone: { uuidSuffix: '0f877', name: 'Verizon Richardson' },
          devices: [],
        },
        {
          cidr: '198.51.200.7/32',
          kind: 'wan',
          zone: { uuidSuffix: 'b0001', name: 'Tenant zone' },
          devices: ['bridge-tenant'],
        },
      ],
    });
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('answers the egress route and not the detail route', async () => {
    await request(server).get(contract.getZctrlEgress.path).set(asOrg(OPERATOR_ORG)).expect(200);

    expect(detailSpy).not.toHaveBeenCalled();
  });

  it('answers 403 to a caller of another organization that holds the permission', async () => {
    await request(server).get(contract.getZctrlEgress.path).set(asOrg(TENANT_ORG)).expect(403);

    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('answers 403 to the operator without the permission', async () => {
    granted.delete(EGRESS_PERMISSION);

    await request(server).get(contract.getZctrlEgress.path).set(asOrg(OPERATOR_ORG)).expect(403);

    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('answers the egress reader key of the operator organization', async () => {
    await request(server).get(contract.getZctrlEgress.path).set('x-api-key', EGRESS_KEY).expect(200);

    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('in the managed edition, answers the egress reader key of the staff organization', async () => {
    managed = true;

    await request(server).get(contract.getZctrlEgress.path).set('x-api-key', EGRESS_KEY).expect(200);

    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('in the managed edition, answers 403 to a key of a tenant organization that holds the permission', async () => {
    managed = true;
    keyRow.organizationId = TENANT_ORG;

    await request(server).get(contract.getZctrlEgress.path).set('x-api-key', EGRESS_KEY).expect(403);

    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('in the managed edition, answers 403 to a staff key without the operator-scope grant', async () => {
    managed = true;
    keyRow.operatorScopeGranted = false;

    await request(server).get(contract.getZctrlEgress.path).set('x-api-key', EGRESS_KEY).expect(403);

    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('in the managed edition, answers 403 to a session of the staff organization outside the operator audience', async () => {
    managed = true;

    await request(server).get(contract.getZctrlEgress.path).set(asOrg(OPERATOR_ORG)).expect(403);

    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('answers 401 without authentication', async () => {
    await request(server).get(contract.getZctrlEgress.path).expect(401);

    expect(queryRaw).not.toHaveBeenCalled();
  });
});
