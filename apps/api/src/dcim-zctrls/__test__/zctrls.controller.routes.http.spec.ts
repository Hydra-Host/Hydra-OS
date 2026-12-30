// Proves the canonical /zctrls pair and the retired /bridges pair answer one body from one service
// call, and that the new paths carry the same authentication and organization scope.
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
import { DesignationOperatorPolicy, OPERATOR_POLICY } from 'src/common/authz/operator-policy';
import { NoStaffPolicy } from 'src/common/authz/staff-policy';
import { ContextService } from 'src/common/context/context.service';
import { REDIS_CLIENT } from 'src/common/redis';
import { DeviceCoreUpdateEffects } from 'src/device-telemetry/device-core-update-effects.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZctrlEgressService } from '../zctrl-egress.service';
import { ZctrlsController } from '../zctrls.controller';
import { ZctrlsService } from '../zctrls.service';

const OWNER_ID = 'user-owner';
const PASSWORD_HASH_ROW = { banned: false, banExpires: null };

// Prisma row keeps its name until the database phase.
function deviceRow(id: string, supplierId: string, name: string) {
  return {
    id,
    name,
    supplierId,
    status: 'ACTIVE',
    zoneId: 'zone-1',
    zone: { id: 'zone-1', name: 'Zone One', region: { id: 'region-1', name: 'EU' } },
    systemSerial: 'SYS-1',
    serial: null,
    assetTag: null,
    description: null,
    supplier: { id: supplierId, name: 'Supplier' },
    deviceModel: null,
    rackAssignment: null,
    primaryIp4: null,
    primaryIp6: null,
    oobIp: null,
    _count: {
      interfaces: 1,
      consolePorts: 0,
      consoleServerPorts: 0,
      powerPorts: 0,
      powerOutlets: 0,
      frontPorts: 0,
      rearPorts: 0,
    },
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    interfaces: [
      {
        name: 'eth0',
        type: null,
        macAddress: 'AA:BB:CC:DD:EE:FF',
        mgmtOnly: false,
        enabled: true,
        markConnected: true,
        ipAddresses: [],
      },
    ],
  };
}

const DEVICES = [deviceRow('dev-org-1', 'org-1', 'Zctrl One'), deviceRow('dev-org-2', 'org-2', 'Zctrl Two')];

function memberRow(organizationId: string) {
  const now = new Date();
  return {
    id: `member-${organizationId}`,
    userId: OWNER_ID,
    organizationId,
    role: OrganizationMembershipRole.Admin,
    assignedRoleId: `role-${organizationId}`,
    createdAt: now,
    updatedAt: now,
    user: { id: OWNER_ID, email: 'owner@example.com', ...PASSWORD_HASH_ROW },
    organization: {
      id: organizationId,
      name: `Org ${organizationId}`,
      slug: organizationId,
      logo: null,
      metadata: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
      members: [],
    },
  };
}

/** Row selection honours the `supplierId` the service puts in `where`, so the scope is real here. */
function matching(row: { supplierId: string }, where: Record<string, unknown> | undefined): boolean {
  return !where?.supplierId || row.supplierId === where.supplierId;
}

describe('zone controller route aliases (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  let service: ZctrlsService;
  let listSpy: ReturnType<typeof vi.spyOn>;
  let detailSpy: ReturnType<typeof vi.spyOn>;
  let grantedPermissions: Set<string>;
  let prismaMock: {
    device: {
      findMany: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
      count: ReturnType<typeof vi.fn>;
    };
  };

  beforeAll(async () => {
    ActiveRecordRegistry.configureForTest({ $queryRaw: vi.fn().mockResolvedValue([]) }, null);
    grantedPermissions = new Set(['dcim:read']);

    const prisma = {
      user: { findUnique: vi.fn().mockResolvedValue(PASSWORD_HASH_ROW) },
      apiKey: { findUnique: vi.fn() },
      device: {
        findMany: vi.fn(async (args: { where?: Record<string, unknown> }) =>
          DEVICES.filter((row) => matching(row, args?.where)),
        ),
        count: vi.fn(
          async (args: { where?: Record<string, unknown> }) =>
            DEVICES.filter((row) => matching(row, args?.where)).length,
        ),
        findUnique: vi.fn(async (args: { where?: Record<string, unknown> }) => {
          const where = args?.where;
          return DEVICES.find((row) => row.id === where?.id && matching(row, where)) ?? null;
        }),
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
    };
    prismaMock = prisma;

    const authClient = {
      api: {
        // The cookie names the organization this caller signed in to.
        getSession: vi.fn(async ({ headers }: { headers: { cookie?: string } }) => {
          const organizationId = /session=(org-\d)/.exec(headers.cookie ?? '')?.[1];
          if (!organizationId) return null;
          return {
            session: { activeOrganizationId: organizationId },
            user: { id: OWNER_ID, email: 'owner@example.com' },
          };
        }),
      },
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [ZctrlsController],
      providers: [
        ZctrlsService,
        ZctrlEgressService,
        ContextService,
        { provide: OPERATOR_POLICY, useClass: DesignationOperatorPolicy },
        {
          provide: OperatorAudienceService,
          useValue: new OperatorAudienceService(new DesignationOperatorPolicy(), new NoStaffPolicy()),
        },
        { provide: APP_GUARD, useClass: UnifiedIdentityGuard },
        { provide: 'AUTH_CLIENT', useValue: authClient },
        {
          provide: AuthRepository,
          useValue: {
            findOrganizationMember: vi.fn(async (_u: string, org: string) => memberRow(org)),
            findStrictSsoGate: vi.fn().mockResolvedValue(null),
          },
        },
        { provide: PrismaClient, useValue: prisma },
        {
          provide: RbacResolverService,
          useValue: { resolveEffectivePermissions: vi.fn(async () => new Set(grantedPermissions)) },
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

    service = moduleRef.get(ZctrlsService);
    listSpy = vi.spyOn(service, 'getZctrlsPaginated');
    detailSpy = vi.spyOn(service, 'getZctrlById');
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    listSpy.mockClear();
    detailSpy.mockClear();
    prismaMock.device.findMany.mockClear();
    prismaMock.device.findUnique.mockClear();
    grantedPermissions.clear();
    grantedPermissions.add('dcim:read');
  });

  const asOrg = (organizationId: string) => ({ cookie: `session=${organizationId}` });

  it('serves the list at both paths with the same status and body from one service call', async () => {
    const query = { page: '1', pageSize: '20' };
    const canonical = await request(server).get(contract.getZctrls.path).query(query).set(asOrg('org-1'));
    const retired = await request(server).get(contract.getBridges.path).query(query).set(asOrg('org-1'));

    expect(canonical.status).toBe(200);
    expect(retired.status).toBe(200);
    expect(canonical.body).toEqual(retired.body);
    expect(canonical.body.data).toHaveLength(1);

    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(listSpy.mock.calls[0][0]).toEqual(listSpy.mock.calls[1][0]);
  });

  it('serves the detail at both paths with the same status and body from one service call', async () => {
    const canonical = await request(server).get(`${contract.getZctrls.path}/dev-org-1`).set(asOrg('org-1'));
    const retired = await request(server).get(`${contract.getBridges.path}/dev-org-1`).set(asOrg('org-1'));

    expect(canonical.status).toBe(200);
    expect(retired.status).toBe(200);
    expect(canonical.body).toEqual(retired.body);
    expect(canonical.body.id).toBe('dev-org-1');

    expect(detailSpy).toHaveBeenCalledTimes(2);
    expect(detailSpy.mock.calls[0]).toEqual(detailSpy.mock.calls[1]);
  });

  it('requires authentication on both canonical paths', async () => {
    await request(server).get(contract.getZctrls.path).expect(401);
    await request(server).get(`${contract.getZctrls.path}/dev-org-1`).expect(401);

    expect(listSpy).not.toHaveBeenCalled();
    expect(detailSpy).not.toHaveBeenCalled();
  });

  it('shows the canonical list only the caller organization zone controllers', async () => {
    const orgOne = await request(server).get(contract.getZctrls.path).set(asOrg('org-1'));
    const orgTwo = await request(server).get(contract.getZctrls.path).set(asOrg('org-2'));

    expect(orgOne.body.data.map((row: { id: string }) => row.id)).toEqual(['dev-org-1']);
    expect(orgTwo.body.data.map((row: { id: string }) => row.id)).toEqual(['dev-org-2']);
  });

  it('answers 404 on the canonical detail for another organization zone controller', async () => {
    await request(server).get(`${contract.getZctrls.path}/dev-org-2`).set(asOrg('org-1')).expect(404);
    await request(server).get(`${contract.getZctrls.path}/dev-org-1`).set(asOrg('org-2')).expect(404);
  });

  it('answers 403 on both canonical paths without the dcim:read permission', async () => {
    grantedPermissions.clear();

    await request(server).get(contract.getZctrls.path).set(asOrg('org-1')).expect(403);
    await request(server).get(`${contract.getZctrls.path}/dev-org-1`).set(asOrg('org-1')).expect(403);

    // The gate sits in front of the query: a caller without dcim:read never reaches the database.
    expect(prismaMock.device.findMany).not.toHaveBeenCalled();
    expect(prismaMock.device.findUnique).not.toHaveBeenCalled();
  });
});
