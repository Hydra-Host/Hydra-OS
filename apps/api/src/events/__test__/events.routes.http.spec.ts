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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventsController } from '../events.controller';
import {
  DEVICE_HEALTH_RECORDED,
  DEVICE_METADATA_UPDATED,
  JOB_EVENT_RECORDED,
  type DeviceEvent,
} from '../events.types';
import { RedisPubSubService } from '../redis-pubsub.service';
import { STREAM_RECHECK_INTERVAL_MS, StreamCredentialCheck } from '../stream-credential-check';

const USER_ID = 'user-1';
const OPERATOR_ORG = 'org-operator';
const TENANT_ORG = 'org-tenant';
const SUPPLIER_ORG = 'org-supplier';
const OTHER_ORG = 'org-other';
const userRow: { banned: boolean; banExpires: Date | null } = { banned: false, banExpires: null };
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
  'staff-org-and-job-reader': ['admin.organizations:read', 'job:read'],
  'staff-org-device-and-job-reader': ['admin.organizations:read', 'device:read', 'job:read'],
  'staff-member': [...systemRoleKeys('member'), 'admin.servers:read'],
  'job-reader': ['job:read'],
  billing: systemRoleKeys('billing'),
  'tenant-with-spoofed-server-read': [...systemRoleKeys('member'), 'admin.servers:read'],
};

interface ApiKeyFixture {
  id: string;
  organizationId: string;
  permissions: string | null;
  operatorScopeGranted: boolean;
  enabled: boolean;
  expiresAt?: Date | null;
}

interface SessionRow {
  id: string;
  userId: string;
  expiresAt: Date;
  createdAt: Date;
  staffHost: boolean;
  activeOrganizationId: string;
  ssoProviderId: string | null;
  user: { id: string; email: string };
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
  'key-op-granted-servers-and-jobs': {
    id: 'ak-op-granted-servers-and-jobs',
    organizationId: OPERATOR_ORG,
    permissions: JSON.stringify({ 'admin.servers': ['read'], device: ['read'], job: ['read'] }),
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
  'key-tenant-unrelated-scope': {
    id: 'ak-tenant-unrelated-scope',
    organizationId: TENANT_ORG,
    permissions: JSON.stringify({ zone: ['read'] }),
    operatorScopeGranted: false,
    enabled: true,
  },
  'key-tenant-device-read': {
    id: 'ak-tenant-device-read',
    organizationId: TENANT_ORG,
    permissions: JSON.stringify({ device: ['read'] }),
    operatorScopeGranted: false,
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
    user: { id: USER_ID, email: 'user@example.com', ...userRow },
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
  let apiKeyById: Map<string, ApiKeyFixture>;
  let sessionRows: Map<string, SessionRow>;

  beforeAll(async () => {
    const managedStaffPolicy = ssoStaffRuleFor(OPERATOR_ORG);
    const operatorPolicy: OperatorPolicy = {
      isInstanceOperator: (org) => !managed && org.isInstanceOperator === true,
    };
    const staffPolicy: StaffPolicy = {
      staffOrganizationId: () => (managed ? managedStaffPolicy.staffOrganizationId() : null),
      isStaff: (candidate) => managed && managedStaffPolicy.isStaff(candidate),
    };

    const prisma = {
      user: { findUnique: vi.fn().mockImplementation(async () => userRow) },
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
              id: `sid-${token}`,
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
            findSessionWithUser: vi.fn(async (id: string) => sessionRows.get(id) ?? null),
          },
        },
        StreamCredentialCheck,
        { provide: PrismaClient, useValue: prisma },
        { provide: ConfigService, useValue: { get: vi.fn(() => 'true') } },
        { provide: 'LoggerServiceUnifiedIdentityGuard', useValue: { warn: vi.fn(), error: vi.fn(), log: vi.fn() } },
        { provide: 'LoggerServiceStreamCredentialCheck', useValue: { warn: vi.fn(), error: vi.fn(), log: vi.fn() } },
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
    userRow.banned = false;
    userRow.banExpires = null;
    apiKeyById = new Map(Object.values(API_KEYS).map((entry) => [entry.id, { ...entry }]));
    sessionRows = new Map(
      Object.entries(SESSIONS).map(([token, fixture]) => [
        `sid-${token}`,
        {
          id: `sid-${token}`,
          userId: USER_ID,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
          createdAt: SESSION_CREATED_AT,
          staffHost: fixture.staffHost,
          activeOrganizationId: fixture.activeOrganizationId,
          ssoProviderId: fixture.ssoProviderId,
          user: { id: USER_ID, email: 'user@example.com' },
        },
      ]),
    );
    eventSource = new Subject<DeviceEvent>();
    onSubscribe = null;
  });

  async function collectStream(
    headers: Record<string, string>,
  ): Promise<{ status: number; contentType: string; frames: DeviceEventFrame[] }> {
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
              contentType: String(res.headers['content-type'] ?? ''),
              frames: parseSseFrames(body),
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

  describe('device read gate', () => {
    it('refuses a Billing-role session with a JSON 403 before any stream header', async () => {
      roleOf[TENANT_ORG] = 'billing';

      const { status, contentType, frames } = await collectStream({ cookie: 'session=tenant' });

      expect(status).toBe(403);
      expect(contentType).toContain('application/json');
      expect(frames).toEqual([]);
    });

    it('refuses an API key scoped to an unrelated permission', async () => {
      const { status, contentType, frames } = await collectStream({ 'x-api-key': 'key-tenant-unrelated-scope' });

      expect(status).toBe(403);
      expect(contentType).toContain('application/json');
      expect(frames).toEqual([]);
    });

    it('delivers its own metadata frames to a Member session', async () => {
      roleOf[TENANT_ORG] = 'member';

      const { status, contentType, frames } = await collectStream({ cookie: 'session=tenant' });

      expect(status).toBe(200);
      expect(contentType).toContain('text/event-stream');
      expect(frames.map((frame) => frame.deviceId)).toEqual(['dev-tenant-rented-from-supplier', 'dev-tenant-job']);
    });

    it('delivers its own metadata frames to an API key scoped to device:read', async () => {
      const { status, frames } = await collectStream({ 'x-api-key': 'key-tenant-device-read' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(['dev-tenant-rented-from-supplier', 'dev-tenant-job']);
    });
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

    it.each(['owner', 'staff-member'])(
      'delivers device and job events of all organizations to a staff session with the %s role, which holds job:read',
      async (role) => {
        onStaffHost = true;
        roleOf[OPERATOR_ORG] = role;

        const { status, frames } = await collectStream({ cookie: 'session=staff-sso' });

        expect(status).toBe(200);
        expect(frames.map((frame) => frame.deviceId)).toEqual(SAMPLE_EVENTS.map((event) => event.deviceId));
      },
    );

    it('delivers job events of all organizations but only own device events to staff holding device:read and job:read without admin.servers:read', async () => {
      onStaffHost = true;
      roleOf[OPERATOR_ORG] = 'staff-org-device-and-job-reader';

      const { status, frames } = await collectStream({ cookie: 'session=staff-sso' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual([
        'dev-operator',
        'dev-other-job',
        'dev-tenant-job',
        'dev-system-job',
      ]);
    });

    it('withholds job events of other organizations from a tenant session holding job:read', async () => {
      delete roleOf[OPERATOR_ORG];
      expect(ROLE_KEYS.member).toContain('job:read');

      const { status, frames } = await collectStream({ cookie: 'session=tenant' });

      expect(status).toBe(200);
      expect(frames.filter((frame) => frame.type === JOB_EVENT_RECORDED).map((frame) => frame.deviceId)).toEqual([
        'dev-tenant-job',
      ]);
    });

    it('withholds job events of other organizations from a staff-org API key holding job:read', async () => {
      onStaffHost = true;

      const { status, frames } = await collectStream({ 'x-api-key': 'key-op-granted-servers-and-jobs' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(['dev-operator']);
    });

    it('refuses a staff-org role holding job:read and no operator-scope key, which is not staff', async () => {
      onStaffHost = true;
      roleOf[OPERATOR_ORG] = 'job-reader';

      const { status, frames } = await collectStream({ cookie: 'session=staff-sso' });

      expect(status).toBe(403);
      expect(frames).toEqual([]);
    });

    it('delivers job events of all organizations and no device events to staff holding job:read without a device read', async () => {
      onStaffHost = true;
      roleOf[OPERATOR_ORG] = 'staff-org-and-job-reader';

      const { status, frames } = await collectStream({ cookie: 'session=staff-sso' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(['dev-other-job', 'dev-tenant-job', 'dev-system-job']);
    });

    it('refuses a staff role holding neither admin.servers:read, device:read nor job:read', async () => {
      onStaffHost = true;
      roleOf[OPERATOR_ORG] = 'staff-org-reader';

      const { status, frames } = await collectStream({ cookie: 'session=staff-sso' });

      expect(status).toBe(403);
      expect(frames).toEqual([]);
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

      expect(granted.status).toBe(403);
      expect(granted.frames).toEqual([]);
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

    it('delivers all device events but no job events to an instance-operator session holding admin.servers:read without job:read', async () => {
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

    it('refuses an instance-operator session holding neither admin.servers:read, device:read nor job:read', async () => {
      roleOf[OPERATOR_ORG] = 'staff-org-reader';

      const { status, frames } = await collectStream({ cookie: 'session=open-operator' });

      expect(status).toBe(403);
      expect(frames).toEqual([]);
    });

    it('delivers job frames and no device frames to an instance-operator session holding only job:read', async () => {
      roleOf[OPERATOR_ORG] = 'job-reader';

      const { status, frames } = await collectStream({ cookie: 'session=open-operator' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(['dev-other-job', 'dev-tenant-job', 'dev-system-job']);
      expect(frames.every((frame) => frame.type === JOB_EVENT_RECORDED)).toBe(true);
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

    it('refuses an instance-operator API key scoped to neither admin.servers:read, device:read nor job:read', async () => {
      roleOf[OPERATOR_ORG] = 'owner';

      const { status, frames } = await collectStream({ 'x-api-key': 'key-op-granted-orgs-only' });

      expect(status).toBe(403);
      expect(frames).toEqual([]);
    });

    it('delivers all device and job events to an instance-operator owner holding both admin.servers:read and job:read', async () => {
      roleOf[OPERATOR_ORG] = 'owner';

      const { status, frames } = await collectStream({ cookie: 'session=open-operator' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(SAMPLE_EVENTS.map((event) => event.deviceId));
    });

    it('delivers all device and job events to an instance-operator API key holding both admin.servers:read and job:read', async () => {
      const { status, frames } = await collectStream({ 'x-api-key': 'key-op-granted-servers-and-jobs' });

      expect(status).toBe(200);
      expect(frames.map((frame) => frame.deviceId)).toEqual(SAMPLE_EVENTS.map((event) => event.deviceId));
    });

    it('withholds job events of other organizations from a tenant session holding job:read', async () => {
      delete roleOf[OPERATOR_ORG];

      const { status, frames } = await collectStream({ cookie: 'session=tenant' });

      expect(status).toBe(200);
      expect(frames.filter((frame) => frame.type === JOB_EVENT_RECORDED).map((frame) => frame.deviceId)).toEqual([
        'dev-tenant-job',
      ]);
    });
  });

  describe('credential recheck of an open stream', () => {
    interface OpenStream {
      status: number;
      frames: DeviceEventFrame[];
      ended: Promise<boolean>;
      close(): void;
    }

    const livePool: DeviceEvent = SAMPLE_EVENTS[1];
    const liveJob: DeviceEvent = SAMPLE_EVENTS[6];
    const openStreams: OpenStream[] = [];

    beforeEach(() => {
      managed = false;
      onStaffHost = false;
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    });

    afterEach(() => {
      for (const stream of openStreams.splice(0)) stream.close();
      vi.useRealTimers();
    });

    function openStream(headers: Record<string, string>): Promise<OpenStream> {
      return new Promise((resolve, reject) => {
        const req = httpRequest(
          { hostname: '127.0.0.1', port, path: '/api/events/devices', method: 'GET', headers },
          (res) => {
            const frames: DeviceEventFrame[] = [];
            let buffered = '';
            const ended = new Promise<boolean>((done) => {
              res.on('end', () => done(true));
              res.on('close', () => done(true));
            });
            res.on('data', (chunk: Buffer) => {
              buffered += chunk.toString('utf8');
              const complete = buffered.lastIndexOf('\n\n');
              if (complete === -1) return;
              frames.push(...parseSseFrames(buffered.slice(0, complete)));
              buffered = buffered.slice(complete + 2);
            });
            const stream: OpenStream = { status: res.statusCode ?? 0, frames, ended, close: () => req.destroy() };
            openStreams.push(stream);
            resolve(stream);
          },
        );
        req.on('error', reject);
        req.end();
      });
    }

    const settled = async (stream: OpenStream): Promise<boolean> =>
      Promise.race([stream.ended, new Promise<boolean>((done) => setTimeout(() => done(false), 1500))]);

    const framesAfter = async (stream: OpenStream, count: number): Promise<void> => {
      await vi.waitFor(() => expect(stream.frames.length).toBeGreaterThanOrEqual(count), { timeout: 1500 });
    };

    async function pastTheInterval(): Promise<void> {
      await vi.advanceTimersByTimeAsync(STREAM_RECHECK_INTERVAL_MS);
    }

    async function expectClosedAfterChange(
      headers: Record<string, string>,
      change: () => void,
      event: DeviceEvent = livePool,
    ): Promise<void> {
      const stream = await openStream(headers);
      expect(stream.status).toBe(200);
      eventSource.next(event);
      await framesAfter(stream, 1);

      change();
      await pastTheInterval();

      expect(await settled(stream)).toBe(true);
      const seen = stream.frames.length;
      eventSource.next(event);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(stream.frames).toHaveLength(seen);
    }

    describe('API key', () => {
      const keyHeaders = { 'x-api-key': 'key-tenant' };
      const tenantEvent = SAMPLE_EVENTS[2];

      it('keeps a valid key open across several intervals and keeps delivering events', async () => {
        const stream = await openStream(keyHeaders);

        for (let round = 0; round < 3; round += 1) {
          await pastTheInterval();
          eventSource.next(tenantEvent);
          await framesAfter(stream, round + 1);
        }

        expect(await settled(stream)).toBe(false);
        expect(stream.frames.map((frame) => frame.deviceId)).toEqual(Array(3).fill('dev-tenant-rented-from-supplier'));
      });

      it('ends the stream once the key is deleted', async () => {
        await expectClosedAfterChange(keyHeaders, () => apiKeyById.delete('ak-tenant'), tenantEvent);
      });

      it('ends the stream once the key is disabled', async () => {
        await expectClosedAfterChange(
          keyHeaders,
          () => {
            const key = apiKeyById.get('ak-tenant');
            if (key) key.enabled = false;
          },
          tenantEvent,
        );
      });

      it('ends the stream once the key expires', async () => {
        await expectClosedAfterChange(
          keyHeaders,
          () => {
            const key = apiKeyById.get('ak-tenant');
            if (key) key.expiresAt = new Date(Date.now() - 1000);
          },
          tenantEvent,
        );
      });

      it('ends the stream once the owner leaves the organization', async () => {
        await expectClosedAfterChange(keyHeaders, () => delete roleOf[TENANT_ORG], tenantEvent);
      });

      it('ends the stream once the owner is banned', async () => {
        await expectClosedAfterChange(
          keyHeaders,
          () => {
            userRow.banned = true;
          },
          tenantEvent,
        );
      });

      it('ends the stream once the role loses the all-organizations device scope', async () => {
        roleOf[OPERATOR_ORG] = 'staff-server-reader';
        await expectClosedAfterChange({ 'x-api-key': 'key-op-granted-servers' }, () => {
          roleOf[OPERATOR_ORG] = 'staff-org-reader';
        });
      });

      it('ends the stream once the role loses job:read', async () => {
        roleOf[OPERATOR_ORG] = 'owner';
        await expectClosedAfterChange(
          { 'x-api-key': 'key-op-granted-all' },
          () => {
            roleOf[OPERATOR_ORG] = 'staff-server-reader';
          },
          liveJob,
        );
      });

      it('keeps the stream open when the role changes without changing what the caller can read', async () => {
        const stream = await openStream(keyHeaders);

        roleOf[TENANT_ORG] = 'admin';
        await pastTheInterval();
        eventSource.next(tenantEvent);
        await framesAfter(stream, 1);

        expect(await settled(stream)).toBe(false);
      });
    });

    describe('session', () => {
      const sessionHeaders = { cookie: 'session=tenant' };
      const tenantEvent = SAMPLE_EVENTS[2];

      it('keeps a valid session open across several intervals and keeps delivering events', async () => {
        const stream = await openStream(sessionHeaders);

        for (let round = 0; round < 3; round += 1) {
          await pastTheInterval();
          eventSource.next(tenantEvent);
          await framesAfter(stream, round + 1);
        }

        expect(await settled(stream)).toBe(false);
      });

      it('ends the stream of managed staff once the role loses job:read', async () => {
        managed = true;
        onStaffHost = true;
        roleOf[OPERATOR_ORG] = 'owner';
        await expectClosedAfterChange(
          { cookie: 'session=staff-sso' },
          () => {
            roleOf[OPERATOR_ORG] = 'staff-server-reader';
          },
          liveJob,
        );
      });

      it('ends the stream once the session is deleted', async () => {
        await expectClosedAfterChange(sessionHeaders, () => sessionRows.delete('sid-tenant'), tenantEvent);
      });

      it('ends the stream once the session expires', async () => {
        await expectClosedAfterChange(
          sessionHeaders,
          () => {
            const row = sessionRows.get('sid-tenant');
            if (row) row.expiresAt = new Date(Date.now() - 1000);
          },
          tenantEvent,
        );
      });

      it('ends the stream once the member is removed from the organization', async () => {
        await expectClosedAfterChange(sessionHeaders, () => delete roleOf[TENANT_ORG], tenantEvent);
      });

      it('ends the stream once the user is banned', async () => {
        await expectClosedAfterChange(
          sessionHeaders,
          () => {
            userRow.banned = true;
          },
          tenantEvent,
        );
      });
    });
  });
});
