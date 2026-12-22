// Device event SSE stream through UnifiedIdentityGuard, real RBAC resolution, and both open and managed staff policies.
// Covers sessions, API keys, anonymous rejection, role/audience spoofing, and job-frame isolation over real HTTP SSE.
import { organizationSsoProviderId } from '@hydrahost/plugin-sdk';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { DeviceEventFrameSchema, type DeviceEventFrame } from '@repo/api-client';
import { PRISMA_CLIENT, RBAC_CONFIG, RbacResolverService } from '@repo/auth/rbac';
import { OrganizationMembershipRole, TenantType } from '@repo/database';
import { randomUUID } from 'crypto';
import { request as httpRequest } from 'http';
import { Observable, Subject } from 'rxjs';
import { AuthRepository } from 'src/auth/auth.repo';
import { UnifiedIdentityGuard } from 'src/auth/unified-identity.guard';
import { ssoStaffRuleFor } from 'src/common/authz/__test__/staff-rule-test-helpers';
import { OperatorAudienceService } from 'src/common/authz/operator-audience';
import { OPERATOR_POLICY, type OperatorPolicy } from 'src/common/authz/operator-policy';
import { STAFF_POLICY, type StaffPolicy } from 'src/common/authz/staff-policy';
import { ContextService } from 'src/common/context/context.service';
import { HUB_APP_PERMISSIONS, MAIN_APP_SYSTEM_ROLES } from 'src/permissions/permissions.constants';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventsController } from '../events.controller';
import {
  DEVICE_HEALTH_RECORDED,
  DEVICE_METADATA_UPDATED,
  JOB_EVENT_RECORDED,
  type DeviceEvent,
} from '../events.types';
import { RedisPubSubService } from '../redis-pubsub.service';

const USER_ID = 'user-1';
const OPERATOR_ORG = 'org-operator';
const TENANT_ORG = 'org-tenant';
const SUPPLIER_ORG = 'org-supplier';
const OTHER_ORG = 'org-other';
const USER_ROW = { banned: false, banExpires: null };
const STAFF_SSO_PROVIDER_ID = organizationSsoProviderId(OPERATOR_ORG);
const SESSION_CREATED_AT = new Date('2026-12-21T10:00:00.000Z');

const systemRoleKeys = (slug: string): string[] =>
  MAIN_APP_SYSTEM_ROLES.find((role) => role.slug === slug)?.permissions ?? [];

const ROLE_KEYS: Record<string, string[]> = {
  owner: systemRoleKeys('owner'),
  admin: systemRoleKeys('admin'),
  member: systemRoleKeys('member'),
  'staff-server-reader': ['admin.servers:read'],
  'staff-org-reader': ['admin.organizations:read'],
  'tenant-with-spoofed-server-read': [...systemRoleKeys('member'), 'admin.servers:read'],
};

interface ApiKeyFixture {
  id: string;
  organizationId: string;
  permissions: string | null;
  operatorScopeGranted: boolean;
  enabled: boolean;
}

interface SessionFixture {
  activeOrganizationId: string;
  staffHost: boolean;
  ssoProviderId: string | null;
}

const API_KEYS: Record<string, ApiKeyFixture> = {
  'key-op-granted-all': {
    id: 'ak-op-granted-all',
    organizationId: OPERATOR_ORG,
    permissions: null,
    operatorScopeGranted: true,
    enabled: true,
  },
  'key-op-granted-servers': {
    id: 'ak-op-granted-servers',
    organizationId: OPERATOR_ORG,
    permissions: JSON.stringify({ 'admin.servers': ['read'] }),
    operatorScopeGranted: true,
    enabled: true,
  },
  'key-op-granted-orgs-only': {
    id: 'ak-op-granted-orgs-only',
    organizationId: OPERATOR_ORG,
    permissions: JSON.stringify({ 'admin.organizations': ['read'] }),
    operatorScopeGranted: true,
    enabled: true,
  },
  'key-op-ungranted': {
    id: 'ak-op-ungranted',
    organizationId: OPERATOR_ORG,
    permissions: null,
    operatorScopeGranted: false,
    enabled: true,
  },
  'key-tenant': {
    id: 'ak-tenant',
    organizationId: TENANT_ORG,
    permissions: null,
    operatorScopeGranted: true,
    enabled: true,
  },
  'key-supplier': {
    id: 'ak-supplier',
    organizationId: SUPPLIER_ORG,
    permissions: null,
    operatorScopeGranted: false,
    enabled: true,
  },
};

const SESSIONS: Record<string, SessionFixture> = {
  'staff-sso': {
    activeOrganizationId: OPERATOR_ORG,
    staffHost: true,
    ssoProviderId: STAFF_SSO_PROVIDER_ID,
  },
  'staff-password': {
    activeOrganizationId: OPERATOR_ORG,
    staffHost: true,
    ssoProviderId: null,
  },
  'staff-customer-host': {
    activeOrganizationId: OPERATOR_ORG,
    staffHost: false,
    ssoProviderId: STAFF_SSO_PROVIDER_ID,
  },
  'open-operator': {
    activeOrganizationId: OPERATOR_ORG,
    staffHost: false,
    ssoProviderId: null,
  },
  tenant: {
    activeOrganizationId: TENANT_ORG,
    staffHost: false,
    ssoProviderId: null,
  },
  'tenant-on-staff-host': {
    activeOrganizationId: TENANT_ORG,
    staffHost: true,
    ssoProviderId: null,
  },
  supplier: {
    activeOrganizationId: SUPPLIER_ORG,
    staffHost: false,
    ssoProviderId: null,
  },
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
      tenantType: organizationId === SUPPLIER_ORG ? TenantType.SupplyCustomer : TenantType.DemandCustomer,
      isInstanceOperator: organizationId === OPERATOR_ORG,
      createdAt: now,
      updatedAt: now,
      members: [],
    },
  };
}

const SAMPLE_EVENTS: readonly DeviceEvent[] = [
  {
    type: DEVICE_METADATA_UPDATED,
    deviceId: 'dev-pool',
    deploymentId: null,
    organizationId: null,
    supplierId: null,
    status: 'inventory',
    powerStatus: null,
  },
  {
    type: DEVICE_METADATA_UPDATED,
    deviceId: 'dev-operator',
    deploymentId: null,
    organizationId: OPERATOR_ORG,
    supplierId: null,
    status: 'provisioned',
    powerStatus: 'on',
  },
  {
    type: DEVICE_METADATA_UPDATED,
    deviceId: 'dev-tenant-rented-from-supplier',
    deploymentId: 'dep-1',
    organizationId: TENANT_ORG,
    supplierId: SUPPLIER_ORG,
    status: 'provisioned',
    powerStatus: 'on',
  },
  {
    type: DEVICE_HEALTH_RECORDED,
    deviceId: 'dev-other-health',
    organizationId: OTHER_ORG,
    supplierId: null,
    healthCheckId: 'hc-1',
    testedAt: '2026-12-21T12:00:00.000Z',
  },
  {
    type: DEVICE_HEALTH_RECORDED,
    deviceId: 'dev-supplier-health',
    organizationId: null,
    supplierId: SUPPLIER_ORG,
    healthCheckId: 'hc-2',
    testedAt: '2026-12-21T12:01:00.000Z',
  },
  {
    type: JOB_EVENT_RECORDED,
    deviceId: 'dev-other-job',
    deploymentId: 'dep-2',
    organizationId: OTHER_ORG,
    supplierId: null,
    jobId: 'job-other',
    phase: 'RUNNING',
  },
  {
    type: JOB_EVENT_RECORDED,
    deviceId: 'dev-tenant-job',
    deploymentId: 'dep-1',
    organizationId: TENANT_ORG,
    supplierId: SUPPLIER_ORG,
    jobId: 'job-tenant',
    phase: 'RUNNING',
  },
  {
    type: JOB_EVENT_RECORDED,
    deviceId: 'dev-system-job',
    deploymentId: null,
    organizationId: null,
    supplierId: null,
    jobId: 'job-system',
    phase: 'RUNNING',
  },
];

function parseSseFrames(body: string): DeviceEventFrame[] {
  const frames: DeviceEventFrame[] = [];
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice('data:'.length).trim();
    if (!payload) continue;
    frames.push(DeviceEventFrameSchema.parse(JSON.parse(payload)));
  }
  return frames;
}

describe('GET /api/events/devices (HTTP)', () => {
  let app: INestApplication;
  let port: number;
  let managed: boolean;
  let onStaffHost: boolean;
  let roleOf: Record<string, string>;
  let eventSource: Subject<DeviceEvent>;
  let onSubscribe: (() => void) | null;

  beforeAll(async () => {
    const managedStaffPolicy = ssoStaffRuleFor(OPERATOR_ORG);
    const operatorPolicy: OperatorPolicy = {
      isInstanceOperator: (org) => !managed && org.isInstanceOperator === true,
    };
    const staffPolicy: StaffPolicy = {
      staffOrganizationId: () => (managed ? managedStaffPolicy.staffOrganizationId() : null),
      isStaff: (candidate) => managed && managedStaffPolicy.isStaff(candidate),
    };

    const apiKeyById = new Map(Object.values(API_KEYS).map((entry) => [entry.id, entry]));

    const prisma = {
      user: { findUnique: vi.fn().mockResolvedValue(USER_ROW) },
      apiKey: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => apiKeyById.get(where.id) ?? null),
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
          const token = /session=([a-z0-9-]+)/.exec(headers.cookie ?? '')?.[1];
          if (!token) return null;
          const fixture = SESSIONS[token];
          if (!fixture) return null;
          return {
            session: {
              activeOrganizationId: fixture.activeOrganizationId,
              staffHost: fixture.staffHost,
              ssoProviderId: fixture.ssoProviderId,
              createdAt: SESSION_CREATED_AT,
            },
            user: { id: USER_ID, email: 'user@example.com' },
          };
        }),
        verifyApiKey: vi.fn(async ({ body }: { body: { key: string } }) => {
          const fixture = API_KEYS[body.key];
          if (!fixture) {
            return { valid: false, error: { code: 'INVALID_KEY', message: 'Invalid key' } };
          }
          return {
            valid: true,
            key: { id: fixture.id, referenceId: USER_ID, name: body.key },
          };
        }),
      },
    };

    const redisPubSub = {
      deviceEvents$: new Observable<DeviceEvent>((subscriber) => {
        const subscription = eventSource.subscribe(subscriber);
        onSubscribe?.();
        return () => subscription.unsubscribe();
      }),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [EventsController],
      providers: [
        ContextService,
        RbacResolverService,
        { provide: RedisPubSubService, useValue: redisPubSub },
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
            findOrganizationMember: vi.fn(async (_user: string, org: string) => {
              const roleId = roleOf[org];
              if (!roleId) return null;
              return memberRow(org, roleId);
            }),
            findStrictSsoGate: vi.fn().mockResolvedValue(null),
          },
        },
        { provide: PrismaClient, useValue: prisma },
        { provide: ConfigService, useValue: { get: vi.fn(() => 'true') } },
        { provide: 'LoggerServiceUnifiedIdentityGuard', useValue: { warn: vi.fn(), error: vi.fn(), log: vi.fn() } },
        { provide: 'LoggerServiceEventsController', useValue: { warn: vi.fn(), error: vi.fn(), log: vi.fn() } },
      ],
    }).compile();

    const contextService = moduleRef.get(ContextService);
    app = moduleRef.createNestApplication();
    app.use((_req: unknown, _res: unknown, next: () => void) => {
      contextService.run({ requestId: randomUUID(), onStaffHost }, next);
    });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP address from Nest HTTP server');
    }
    port = address.port;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    managed = true;
    onStaffHost = false;
    roleOf = {
      [OPERATOR_ORG]: 'owner',
      [TENANT_ORG]: 'member',
      [SUPPLIER_ORG]: 'member',
    };
    eventSource = new Subject<DeviceEvent>();
    onSubscribe = null;
  });

  async function collectStream(headers: Record<string, string>): Promise<{ status: number; frames: DeviceEventFrame[] }> {
    eventSource = new Subject<DeviceEvent>();
    return new Promise((resolve, reject) => {
      onSubscribe = () => {
        for (const event of SAMPLE_EVENTS) {
          eventSource.next(event);
        }
        eventSource.complete();
      };

      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/events/devices',
          method: 'GET',
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            const body = Buffer.concat(chunks).toString('utf8');
            resolve({
              status,
              frames: status === 200 ? parseSseFrames(body) : [],
            });
          });
        },
      );
      req.on('error', reject);
      req.end();
    });
  }

  it('rejects an anonymous request with 401', async () => {
    const { status, frames } = await collectStream({});

    expect(status).toBe(401);
    expect(frames).toEqual([]);
  });

  describe('managed edition', () => {
    it('delivers device metadata and health events of all organizations to staff holding admin.servers:read', async () => {
      onStaffHost = true;
      roleOf[OPERATOR_ORG] = 'staff-server-reader';

      const { status, frames } = await collectStream({ cookie: 'session=staff-sso' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual([
        'dev-pool',
        'dev-operator',
        'dev-tenant-rented-from-supplier',
        'dev-other-health',
        'dev-supplier-health',
      ]);
      expect(frames.every((frame) => frame.type !== JOB_EVENT_RECORDED)).toBe(true);
    });

    it('delivers device events of all organizations to an owner staff session and withholds cross-org job frames', async () => {
      onStaffHost = true;
      roleOf[OPERATOR_ORG] = 'owner';

      const { status, frames } = await collectStream({ cookie: 'session=staff-sso' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual([
        'dev-pool',
        'dev-operator',
        'dev-tenant-rented-from-supplier',
        'dev-other-health',
        'dev-supplier-health',
      ]);
    });

    it('keeps org-filtered delivery for a staff role without admin.servers:read', async () => {
      onStaffHost = true;
      roleOf[OPERATOR_ORG] = 'staff-org-reader';

      const { status, frames } = await collectStream({ cookie: 'session=staff-sso' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(['dev-operator']);
    });

    it('keeps org-filtered delivery for a staff-org member with a non-qualifying role on the staff hostname', async () => {
      onStaffHost = true;
      roleOf[OPERATOR_ORG] = 'admin';

      const { status, frames } = await collectStream({ cookie: 'session=staff-sso' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(['dev-operator']);
    });

    it('keeps org-filtered delivery for a staff-org password session without an SSO stamp', async () => {
      onStaffHost = true;
      roleOf[OPERATOR_ORG] = 'owner';

      const { status, frames } = await collectStream({ cookie: 'session=staff-password' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(['dev-operator']);
    });

    it('keeps org-filtered delivery for a staff-org member on the customer hostname', async () => {
      onStaffHost = false;
      roleOf[OPERATOR_ORG] = 'owner';

      const { status, frames } = await collectStream({ cookie: 'session=staff-customer-host' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(['dev-operator']);
    });

    it('keeps org-filtered delivery for a tenant session even if the role row carries admin.servers:read', async () => {
      onStaffHost = false;
      delete roleOf[OPERATOR_ORG];
      roleOf[TENANT_ORG] = 'tenant-with-spoofed-server-read';

      const { status, frames } = await collectStream({ cookie: 'session=tenant' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(['dev-tenant-rented-from-supplier', 'dev-tenant-job']);
    });

    it('keeps org-filtered delivery for a tenant session on the staff hostname', async () => {
      onStaffHost = true;
      delete roleOf[OPERATOR_ORG];
      roleOf[TENANT_ORG] = 'tenant-with-spoofed-server-read';

      const { status, frames } = await collectStream({ cookie: 'session=tenant-on-staff-host' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(['dev-tenant-rented-from-supplier', 'dev-tenant-job']);
    });

    it('delivers only supplier-matched device events and no cross-org job frames to a supplier session', async () => {
      onStaffHost = false;
      delete roleOf[OPERATOR_ORG];

      const { status, frames } = await collectStream({ cookie: 'session=supplier' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(['dev-tenant-rented-from-supplier', 'dev-supplier-health']);
    });

    it('keeps org-filtered delivery for managed staff-org API keys because API keys are outside the operator audience', async () => {
      onStaffHost = true;
      roleOf[OPERATOR_ORG] = 'owner';

      const granted = await collectStream({ 'x-api-key': 'key-op-granted-servers' });
      const grantedAll = await collectStream({ 'x-api-key': 'key-op-granted-all' });
      const ungranted = await collectStream({ 'x-api-key': 'key-op-ungranted' });

      expect(granted.status).toBe(200);
      expect(granted.frames.map((frame) => frame.deviceId)).toEqual(['dev-operator']);
      expect(grantedAll.status).toBe(200);
      expect(grantedAll.frames.map((frame) => frame.deviceId)).toEqual(['dev-operator']);
      expect(ungranted.status).toBe(200);
      expect(ungranted.frames.map((frame) => frame.deviceId)).toEqual(['dev-operator']);
    });

    it('keeps org-filtered delivery for tenant and supplier API keys', async () => {
      roleOf[TENANT_ORG] = 'tenant-with-spoofed-server-read';

      const tenant = await collectStream({ 'x-api-key': 'key-tenant' });
      const supplier = await collectStream({ 'x-api-key': 'key-supplier' });

      expect(tenant.status).toBe(200);
      expect(tenant.frames.map((frame) => frame.deviceId)).toEqual(['dev-tenant-rented-from-supplier', 'dev-tenant-job']);
      expect(supplier.status).toBe(200);
      expect(supplier.frames.map((frame) => frame.deviceId)).toEqual([
        'dev-tenant-rented-from-supplier',
        'dev-supplier-health',
      ]);
    });
  });

  describe('open edition', () => {
    beforeEach(() => {
      managed = false;
      onStaffHost = false;
    });

    it('delivers all device events to an instance-operator session holding admin.servers:read', async () => {
      roleOf[OPERATOR_ORG] = 'staff-server-reader';

      const { status, frames } = await collectStream({ cookie: 'session=open-operator' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual([
        'dev-pool',
        'dev-operator',
        'dev-tenant-rented-from-supplier',
        'dev-other-health',
        'dev-supplier-health',
      ]);
    });

    it('keeps org-filtered delivery for an instance-operator session lacking admin.servers:read', async () => {
      roleOf[OPERATOR_ORG] = 'staff-org-reader';

      const { status, frames } = await collectStream({ cookie: 'session=open-operator' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(['dev-operator']);
    });

    it('delivers all device events to an instance-operator API key holding admin.servers:read', async () => {
      roleOf[OPERATOR_ORG] = 'owner';

      const { status, frames } = await collectStream({ 'x-api-key': 'key-op-granted-servers' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual([
        'dev-pool',
        'dev-operator',
        'dev-tenant-rented-from-supplier',
        'dev-other-health',
        'dev-supplier-health',
      ]);
    });

    it('keeps org-filtered delivery for an instance-operator API key without admin.servers:read', async () => {
      roleOf[OPERATOR_ORG] = 'owner';

      const { status, frames } = await collectStream({ 'x-api-key': 'key-op-granted-orgs-only' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(['dev-operator']);
    });

    it('delivers all device and job events to an instance-operator owner holding both admin.servers:read and job:read', async () => {
      roleOf[OPERATOR_ORG] = 'owner';

      const { status, frames } = await collectStream({ cookie: 'session=open-operator' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(SAMPLE_EVENTS.map((event) => event.deviceId));
    });
  });
});
