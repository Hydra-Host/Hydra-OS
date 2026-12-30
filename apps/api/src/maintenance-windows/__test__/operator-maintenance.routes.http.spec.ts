// The ten maintenance routes through the identity guard and the real resolver over the hub catalog: only the
// operator audience reaches them, and within it the key of the route decides. The records are spied.
import { ConflictException, NotFoundException, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { PRISMA_CLIENT, RBAC_CONFIG, RbacResolverService } from '@repo/auth/rbac';
import { DeviceRole, OrganizationMembershipRole } from '@repo/database';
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
import { ZoneRecord } from 'src/zones/zone.record';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceMaintenanceRecord } from '../device-maintenance.record';
import { MaintenanceServerRecord } from '../maintenance-server.record';
import { OperatorMaintenanceController } from '../operator-maintenance.controller';
import { OperatorMaintenanceService } from '../operator-maintenance.service';
import { ZoneMaintenanceRecord } from '../zone-maintenance.record';

const USER_ID = 'user-1';
const OPERATOR_ORG = 'org-1';
const TENANT_ORG = 'org-2';
const USER_ROW = { banned: false, banExpires: null };
const DEVICE_ID = randomUUID();
const ZONE_ID = 'zone-1';
const AT = new Date('2026-12-01T10:00:00.000Z');

const systemRoleKeys = (slug: string): string[] =>
  MAIN_APP_SYSTEM_ROLES.find((role) => role.slug === slug)?.permissions ?? [];
const ROLE_KEYS: Record<string, string[]> = {
  owner: systemRoleKeys('owner'),
  admin: systemRoleKeys('admin'),
  'operator-reader': ['admin.servers:read', 'admin.zones:read'],
  'operator-maintainer': ['admin.servers:maintenance', 'admin.zones:maintenance'],
  'operator-full': [
    'admin.servers:read',
    'admin.servers:maintenance',
    'admin.zones:read',
    'admin.zones:maintenance',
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

const deviceRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'window-1',
  deviceId: DEVICE_ID,
  reason: 'RMA',
  message: null,
  expectedEndAt: null,
  enabledAt: AT,
  enabledBy: USER_ID,
  disabledAt: null,
  disabledBy: null,
  createdAt: AT,
  updatedAt: AT,
  ...overrides,
});
const zoneRow = (overrides: Record<string, unknown> = {}) => {
  const { deviceId: _deviceId, ...rest } = deviceRow(overrides);
  return { ...rest, zoneId: ZONE_ID };
};

type MockApiKeyRow = {
  organizationId: string;
  permissions: string | null;
  operatorScopeGranted: boolean;
  enabled: boolean;
};

describe('operator maintenance routes (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  let roleOf: Record<string, string>;
  let apiKeys: Record<string, MockApiKeyRow>;

  beforeAll(async () => {
    const operatorPolicy: OperatorPolicy = { isInstanceOperator: (org) => org.isInstanceOperator === true };
    const staffPolicy: StaffPolicy = { staffOrganizationId: () => null, isStaff: () => false };

    const prisma = {
      user: {
        findUnique: vi.fn().mockResolvedValue(USER_ROW),
        findMany: vi.fn().mockResolvedValue([{ id: USER_ID, email: 'user@example.com' }]),
      },
      apiKey: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => apiKeys[where.id] ?? null),
      },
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
            session: { activeOrganizationId: organizationId },
            user: { id: USER_ID, email: 'user@example.com' },
          };
        }),
        verifyApiKey: vi.fn(async ({ body }: { body: { key: string } }) => {
          const id = /^key-(.+)$/.exec(body.key)?.[1];
          if (!id || !apiKeys[id]) return { valid: false, error: { code: 'INVALID_KEY', message: 'Invalid API key' } };
          return { valid: true, error: null, key: { id, referenceId: USER_ID, name: `Key ${id}` } };
        }),
      },
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [OperatorMaintenanceController],
      providers: [
        OperatorMaintenanceService,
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
        { provide: 'LoggerServiceOperatorMaintenanceService', useValue: { warn: vi.fn(), error: vi.fn(), log: vi.fn() } },
      ],
    }).compile();

    const contextService = moduleRef.get(ContextService);
    app = moduleRef.createNestApplication();
    app.use((_req: unknown, _res: unknown, next: () => void) => {
      contextService.run({ requestId: randomUUID() }, next);
    });
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    roleOf = { [OPERATOR_ORG]: 'owner', [TENANT_ORG]: 'owner' };
    apiKeys = {};
    vi.spyOn(MaintenanceServerRecord, 'requireLiveUnscoped').mockResolvedValue(
      MaintenanceServerRecord.fromRow({ id: DEVICE_ID, role: DeviceRole.Server, deletedAt: null }),
    );
    vi.spyOn(ZoneRecord, 'findOneUnscoped').mockResolvedValue(
      ZoneRecord.fromRow({
        id: ZONE_ID,
        uuidSuffix: null,
        internalName: null,
        name: 'Zone 1',
        organizationId: OPERATOR_ORG,
        approvalState: 'APPROVED',
        createdAt: AT,
        updatedAt: AT,
        deletedAt: null,
      }),
    );
    vi.spyOn(DeviceMaintenanceRecord, 'open').mockResolvedValue(DeviceMaintenanceRecord.fromRow(deviceRow()));
    vi.spyOn(DeviceMaintenanceRecord, 'closeActive').mockResolvedValue(
      DeviceMaintenanceRecord.fromRow(deviceRow({ disabledAt: AT, disabledBy: USER_ID })),
    );
    vi.spyOn(DeviceMaintenanceRecord, 'updateActive').mockResolvedValue(DeviceMaintenanceRecord.fromRow(deviceRow()));
    vi.spyOn(DeviceMaintenanceRecord, 'findActive').mockResolvedValue(DeviceMaintenanceRecord.fromRow(deviceRow()));
    vi.spyOn(DeviceMaintenanceRecord, 'listHistory').mockResolvedValue([DeviceMaintenanceRecord.fromRow(deviceRow())]);
    vi.spyOn(ZoneMaintenanceRecord, 'open').mockResolvedValue(ZoneMaintenanceRecord.fromRow(zoneRow()));
    vi.spyOn(ZoneMaintenanceRecord, 'closeActive').mockResolvedValue(
      ZoneMaintenanceRecord.fromRow(zoneRow({ disabledAt: AT, disabledBy: USER_ID })),
    );
    vi.spyOn(ZoneMaintenanceRecord, 'updateActive').mockResolvedValue(ZoneMaintenanceRecord.fromRow(zoneRow()));
    vi.spyOn(ZoneMaintenanceRecord, 'findActive').mockResolvedValue(ZoneMaintenanceRecord.fromRow(zoneRow()));
    vi.spyOn(ZoneMaintenanceRecord, 'listHistory').mockResolvedValue([ZoneMaintenanceRecord.fromRow(zoneRow())]);
  });

  afterEach(() => vi.restoreAllMocks());

  const asOrg = (organizationId: string) => ({ cookie: `session=${organizationId}` });
  const asApiKey = (id: string) => ({ 'x-api-key': `key-${id}` });
  const serverBase = `/api/v1/operator/servers/${DEVICE_ID}/maintenance`;
  const zoneBase = `/api/v1/operator/zones/${ZONE_ID}/maintenance`;

  async function statusesWithHeaders(headers: Record<string, string>) {
    const codes = async (base: string, enableBody: object) => ({
      enable: (await request(server).post(`${base}/enable`).set(headers).send(enableBody)).status,
      update: (await request(server).patch(base).set(headers).send({ reason: 'Shipped' })).status,
      disable: (await request(server).post(`${base}/disable`).set(headers).send({})).status,
      status: (await request(server).get(base).set(headers)).status,
      history: (await request(server).get(`${base}/history`).set(headers)).status,
    });
    return {
      server: await codes(serverBase, { reason: 'RMA' }),
      zone: await codes(zoneBase, { reason: 'Power work' }),
    };
  }

  function statuses(organizationId: string | null) {
    return statusesWithHeaders(organizationId === null ? {} : asOrg(organizationId));
  }

  const allWith = (code: number) => {
    const row = { enable: code, update: code, disable: code, status: code, history: code };
    return { server: row, zone: row };
  };

  function expectNoWrites() {
    expect(DeviceMaintenanceRecord.open).not.toHaveBeenCalled();
    expect(DeviceMaintenanceRecord.closeActive).not.toHaveBeenCalled();
    expect(DeviceMaintenanceRecord.updateActive).not.toHaveBeenCalled();
    expect(ZoneMaintenanceRecord.open).not.toHaveBeenCalled();
    expect(ZoneMaintenanceRecord.closeActive).not.toHaveBeenCalled();
    expect(ZoneMaintenanceRecord.updateActive).not.toHaveBeenCalled();
  }

  it('answers 403 on every route to a tenant Owner and writes nothing', async () => {
    expect(await statuses(TENANT_ORG)).toEqual(allWith(403));
    expectNoWrites();
  });

  it('answers 401 without a session', async () => {
    expect(await statuses(null)).toEqual(allWith(401));
    expectNoWrites();
  });

  it('lets the Owner of the instance operator organization reach every route', async () => {
    expect(await statuses(OPERATOR_ORG)).toEqual(allWith(200));
  });

  it('answers 403 on every route to the Admin system role of the operator organization', async () => {
    roleOf[OPERATOR_ORG] = 'admin';

    expect(await statuses(OPERATOR_ORG)).toEqual(allWith(403));
    expectNoWrites();
  });

  it('lets an operator read-only role read but answers 403 to every write', async () => {
    roleOf[OPERATOR_ORG] = 'operator-reader';

    expect(await statuses(OPERATOR_ORG)).toEqual({
      server: { enable: 403, update: 403, disable: 403, status: 200, history: 200 },
      zone: { enable: 403, update: 403, disable: 403, status: 200, history: 200 },
    });
    expectNoWrites();
  });

  it('lets an operator role with only the maintenance keys write but answers 403 to the reads', async () => {
    roleOf[OPERATOR_ORG] = 'operator-maintainer';

    expect(await statuses(OPERATOR_ORG)).toEqual({
      server: { enable: 200, update: 200, disable: 200, status: 403, history: 403 },
      zone: { enable: 200, update: 200, disable: 200, status: 403, history: 403 },
    });
  });

  it('lets an operator custom role with the four keys reach every route', async () => {
    roleOf[OPERATOR_ORG] = 'operator-full';

    expect(await statuses(OPERATOR_ORG)).toEqual(allWith(200));
  });

  it('returns the server window with the actor email and the zone window under its own key', async () => {
    const serverResponse = await request(server)
      .post(`${serverBase}/enable`)
      .set(asOrg(OPERATOR_ORG))
      .send({ reason: 'RMA', message: 'Replacing a DIMM', expectedEndAt: '2026-12-02T10:00:00.000Z' })
      .expect(200);
    const zoneResponse = await request(server).get(zoneBase).set(asOrg(OPERATOR_ORG)).expect(200);

    expect(serverResponse.body.active).toMatchObject({
      deviceId: DEVICE_ID,
      reason: 'RMA',
      enabledByEmail: 'user@example.com',
      disabledAt: null,
    });
    expect(DeviceMaintenanceRecord.open).toHaveBeenCalledWith(DEVICE_ID, {
      reason: 'RMA',
      message: 'Replacing a DIMM',
      expectedEndAt: new Date('2026-12-02T10:00:00.000Z'),
      userId: USER_ID,
    });
    expect(zoneResponse.body.active).toMatchObject({ zoneId: ZONE_ID });
    expect(zoneResponse.body.active).not.toHaveProperty('deviceId');
  });

  it('answers 404 for an unknown server', async () => {
    vi.mocked(MaintenanceServerRecord.requireLiveUnscoped).mockRejectedValue(new NotFoundException('Device not found'));

    await request(server).get(serverBase).set(asOrg(OPERATOR_ORG)).expect(404);
    await request(server).post(`${serverBase}/enable`).set(asOrg(OPERATOR_ORG)).send({ reason: 'RMA' }).expect(404);
    expectNoWrites();
  });

  it('answers 404 for an unknown zone', async () => {
    vi.mocked(ZoneRecord.findOneUnscoped).mockResolvedValue(null);

    await request(server).get(zoneBase).set(asOrg(OPERATOR_ORG)).expect(404);
    await request(server).post(`${zoneBase}/enable`).set(asOrg(OPERATOR_ORG)).send({ reason: 'x' }).expect(404);
    expectNoWrites();
  });

  it('answers 404 when closing or updating a window that is not open', async () => {
    vi.mocked(DeviceMaintenanceRecord.closeActive).mockResolvedValue(null);
    vi.mocked(ZoneMaintenanceRecord.updateActive).mockResolvedValue(null);

    await request(server).post(`${serverBase}/disable`).set(asOrg(OPERATOR_ORG)).send({}).expect(404);
    await request(server).patch(zoneBase).set(asOrg(OPERATOR_ORG)).send({ reason: 'x' }).expect(404);
  });

  it('answers 409 when a window is already open', async () => {
    vi.mocked(DeviceMaintenanceRecord.open).mockRejectedValue(new ConflictException('Server is already in maintenance'));
    vi.mocked(ZoneMaintenanceRecord.open).mockRejectedValue(new ConflictException('Zone is already in maintenance'));

    await request(server).post(`${serverBase}/enable`).set(asOrg(OPERATOR_ORG)).send({ reason: 'RMA' }).expect(409);
    await request(server).post(`${zoneBase}/enable`).set(asOrg(OPERATOR_ORG)).send({ reason: 'x' }).expect(409);
  });

  it('answers 400 for an empty reason or an expected end without an offset', async () => {
    await request(server).post(`${serverBase}/enable`).set(asOrg(OPERATOR_ORG)).send({ reason: '' }).expect(400);
    await request(server)
      .post(`${zoneBase}/enable`)
      .set(asOrg(OPERATOR_ORG))
      .send({ reason: 'x', expectedEndAt: '2026-12-02 10:00' })
      .expect(400);
    expectNoWrites();
  });

  describe('API key authentication', () => {
    it('lets an operator-org API key with inherited owner permissions reach every route', async () => {
      apiKeys['op-owner'] = {
        organizationId: OPERATOR_ORG,
        permissions: null,
        operatorScopeGranted: true,
        enabled: true,
      };

      expect(await statusesWithHeaders(asApiKey('op-owner'))).toEqual(allWith(200));
    });

    it('lets an operator-org API key scoped to admin.servers read and maintenance reach only server routes', async () => {
      apiKeys['op-servers-full'] = {
        organizationId: OPERATOR_ORG,
        permissions: JSON.stringify({ 'admin.servers': ['read', 'maintenance'] }),
        operatorScopeGranted: true,
        enabled: true,
      };

      expect(await statusesWithHeaders(asApiKey('op-servers-full'))).toEqual({
        server: { enable: 200, update: 200, disable: 200, status: 200, history: 200 },
        zone: { enable: 403, update: 403, disable: 403, status: 403, history: 403 },
      });
      expect(ZoneMaintenanceRecord.open).not.toHaveBeenCalled();
      expect(ZoneMaintenanceRecord.updateActive).not.toHaveBeenCalled();
      expect(ZoneMaintenanceRecord.closeActive).not.toHaveBeenCalled();
    });

    it('lets an operator-org API key with only admin.servers:read read servers and denies writes without writing', async () => {
      apiKeys['op-servers-read'] = {
        organizationId: OPERATOR_ORG,
        permissions: JSON.stringify({ 'admin.servers': ['read'] }),
        operatorScopeGranted: true,
        enabled: true,
      };

      expect(await statusesWithHeaders(asApiKey('op-servers-read'))).toEqual({
        server: { enable: 403, update: 403, disable: 403, status: 200, history: 200 },
        zone: { enable: 403, update: 403, disable: 403, status: 403, history: 403 },
      });
      expectNoWrites();
    });

    it('lets an operator-org API key with only admin.servers:maintenance write servers and denies reads', async () => {
      apiKeys['op-servers-write'] = {
        organizationId: OPERATOR_ORG,
        permissions: JSON.stringify({ 'admin.servers': ['maintenance'] }),
        operatorScopeGranted: true,
        enabled: true,
      };

      expect(await statusesWithHeaders(asApiKey('op-servers-write'))).toEqual({
        server: { enable: 200, update: 200, disable: 200, status: 403, history: 403 },
        zone: { enable: 403, update: 403, disable: 403, status: 403, history: 403 },
      });
      expect(ZoneMaintenanceRecord.open).not.toHaveBeenCalled();
      expect(ZoneMaintenanceRecord.updateActive).not.toHaveBeenCalled();
      expect(ZoneMaintenanceRecord.closeActive).not.toHaveBeenCalled();
    });

    it('answers 403 to an operator-org API key whose role lacks operator maintenance keys and writes nothing', async () => {
      roleOf[OPERATOR_ORG] = 'admin';
      apiKeys['op-admin'] = {
        organizationId: OPERATOR_ORG,
        permissions: null,
        operatorScopeGranted: true,
        enabled: true,
      };

      expect(await statusesWithHeaders(asApiKey('op-admin'))).toEqual(allWith(403));
      expectNoWrites();
    });

    it('answers 403 to an operator-org API key scoped only to tenant permissions and writes nothing', async () => {
      apiKeys['op-tenant-scope'] = {
        organizationId: OPERATOR_ORG,
        permissions: JSON.stringify({ device: ['read'] }),
        operatorScopeGranted: true,
        enabled: true,
      };

      expect(await statusesWithHeaders(asApiKey('op-tenant-scope'))).toEqual(allWith(403));
      expectNoWrites();
    });

    it('answers 403 to a tenant-org API key even with owner role and operatorScopeGranted and writes nothing', async () => {
      apiKeys['tenant-key'] = {
        organizationId: TENANT_ORG,
        permissions: JSON.stringify({ 'admin.servers': ['read', 'maintenance'] }),
        operatorScopeGranted: true,
        enabled: true,
      };

      expect(await statusesWithHeaders(asApiKey('tenant-key'))).toEqual(allWith(403));
      expectNoWrites();
    });

    it('answers 401 to an invalid or disabled API key and writes nothing', async () => {
      apiKeys['disabled-key'] = {
        organizationId: OPERATOR_ORG,
        permissions: null,
        operatorScopeGranted: true,
        enabled: false,
      };

      expect(await statusesWithHeaders(asApiKey('nonexistent'))).toEqual(allWith(401));
      expect(await statusesWithHeaders(asApiKey('disabled-key'))).toEqual(allWith(401));
      expectNoWrites();
    });
  });
});
