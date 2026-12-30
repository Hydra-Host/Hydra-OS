import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AuthClient } from '@repo/auth';
import { OrganizationMembershipRole } from '@repo/database';
import { request as httpRequest, type Server } from 'http';
import type { AddressInfo } from 'net';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { composeHubModule } from '../src/hub-module';
import { PrismaClient } from '../src/prisma/prisma.client';
import { makeAuthzFixtures } from './support/authz-fixtures';

describe('authorization gate matrix (e2e, per resource)', () => {
  let app: INestApplication;
  let server: Server;
  let prisma: PrismaClient;
  let authClient: AuthClient;
  let fx: ReturnType<typeof makeAuthzFixtures>;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [await composeHubModule({ applyPluginMigrations: false })],
    }).compile();
    app = moduleFixture.createNestApplication();
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
    prisma = app.get(PrismaClient);
    authClient = app.get('AUTH_CLIENT');
    fx = makeAuthzFixtures(prisma, authClient);
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const ENDPOINTS: Array<{ resource: string; path: string; perm: string; unrelated: string }> = [
    { resource: 'api-key', path: '/api/v1/organizations/api-keys', perm: 'api-key:read', unrelated: 'zone:read' },
    { resource: 'webhook', path: '/api/v1/organizations/webhooks', perm: 'webhook:read', unrelated: 'zone:read' },
    { resource: 'member', path: '/api/v1/organizations/memberships', perm: 'member:read', unrelated: 'zone:read' },
    { resource: 'ipam', path: '/api/v1/ipam/vrfs', perm: 'ipam:read', unrelated: 'zone:read' },
    { resource: 'device', path: '/api/v1/servers', perm: 'device:read', unrelated: 'zone:read' },
    { resource: 'device-model', path: '/api/v1/device-models', perm: 'device-model:read', unrelated: 'zone:read' },
    { resource: 'facility', path: '/api/v1/facilities', perm: 'dcim:read', unrelated: 'zone:read' },
    { resource: 'role', path: '/api/v1/organizations/roles', perm: 'member:read', unrelated: 'zone:read' },
    { resource: 'zone', path: '/api/v1/zones', perm: 'zone:read', unrelated: 'api-key:read' },
    { resource: 'deployment', path: '/api/v1/deployments', perm: 'deployment:read', unrelated: 'api-key:read' },
    {
      resource: 'server-filter-options',
      path: '/api/v1/servers/filter-options',
      perm: 'device:read',
      unrelated: 'zone:read',
    },
    { resource: 'server-test-runs', path: '/api/v1/servers/test-runs', perm: 'device:read', unrelated: 'zone:read' },
    {
      resource: 'interruptible-claims',
      path: '/api/v1/deployments/interruptible-claims',
      perm: 'deployment:read',
      unrelated: 'api-key:read',
    },
    {
      resource: 'monitorable device',
      path: '/api/v1/plugins/device-monitoring/devices',
      perm: 'device:read',
      unrelated: 'zone:read',
    },
    {
      resource: 'monitoring proxy',
      path: '/api/v1/device-monitoring/prometheus/api/v1/label/hostname/values',
      perm: 'device:read',
      unrelated: 'zone:read',
    },
    {
      resource: 'monitorable device page',
      path: '/api/v1/plugins/device-monitoring/devices/paged',
      perm: 'device:read',
      unrelated: 'zone:read',
    },
  ];

  const LENDER_ENDPOINTS: typeof ENDPOINTS = [
    {
      resource: 'lender association list',
      path: '/api/v1/plugins/lender-device-associations/associations',
      perm: 'device:read',
      unrelated: 'zone:read',
    },
    {
      resource: 'lender legacy association list',
      path: '/api/v1/plugins/lender-device-associations/legacy/associations',
      perm: 'device:read',
      unrelated: 'zone:read',
    },
    {
      resource: 'lender legacy test run list',
      path: '/api/v1/plugins/lender-device-associations/legacy/test-runs',
      perm: 'device:read',
      unrelated: 'zone:read',
    },
    {
      resource: 'lender dashboard',
      path: '/api/v1/plugins/lender-device-associations/dashboard-summary',
      perm: 'device:read',
      unrelated: 'zone:read',
    },
  ];

  const lenderPluginPresent = existsSync(
    join(__dirname, '../../../packages/plugins/lender-device-associations/package.json'),
  );

  const registerRows = (rows: typeof ENDPOINTS) => {
    for (const { resource, path, perm, unrelated } of rows) {
      describe(`${resource} → ${path}`, () => {
        it(`allows a key scoped to ${perm} → 200`, async () => {
          const a = await fx.actor(OrganizationMembershipRole.Owner, [perm]);
          await request(server).get(path).set('x-api-key', a.authKey.key).expect(200);
        });

        it(`blocks a key without ${perm} → 403`, async () => {
          const a = await fx.actor(OrganizationMembershipRole.Owner, [unrelated]);
          await request(server).get(path).set('x-api-key', a.authKey.key).expect(403);
        });
      });
    }
  };

  registerRows(ENDPOINTS);

  describe('device monitoring per-device and per-deployment reads', () => {
    const NO_PERMISSION = 'You do not have permission to perform this action';
    const ROUTES = [
      { path: (id: string) => `/api/v1/plugins/device-monitoring/devices/${id}/available-metrics`, resource: 'device' },
      {
        path: (id: string) => `/api/v1/plugins/device-monitoring/deployments/${id}/available-metrics`,
        resource: 'deployment',
      },
      { path: (id: string) => `/api/v1/plugins/device-monitoring/metrics/${id}/available`, resource: 'device' },
      { path: (id: string) => `/api/v1/plugins/device-monitoring/metrics/${id}`, resource: 'device' },
      { path: (id: string) => `/api/v1/plugins/device-monitoring/deployments/${id}/metrics`, resource: 'deployment' },
    ];

    for (const { path, resource } of ROUTES) {
      const label = path(':id');

      it(`${label} refuses a key without device:read with the permission message`, async () => {
        const a = await fx.actor(OrganizationMembershipRole.Owner, ['zone:read']);
        const res = await request(server).get(path(fx.uniq())).set('x-api-key', a.authKey.key).expect(403);
        expect(res.body.message).toBe(NO_PERMISSION);
      });

      it(`${label} reaches the ${resource} access check with a device:read key`, async () => {
        const a = await fx.actor(OrganizationMembershipRole.Owner, ['device:read']);
        const id = fx.uniq();
        const res = await request(server).get(path(id)).set('x-api-key', a.authKey.key).expect(403);
        expect(res.body.message).toBe(`You do not have access to ${resource} ${id}`);
      });
    }
  });

  describe.skipIf(!lenderPluginPresent)('optional plugin reads', () => {
    registerRows(LENDER_ENDPOINTS);

    describe('lender test run reads', () => {
      const NO_PERMISSION = 'You do not have permission to perform this action';
      const NIL_ID = '00000000-0000-4000-8000-000000000000';
      const LIST = '/api/v1/plugins/lender-device-associations/legacy/test-runs';
      const BY_ID = `/api/v1/plugins/lender-device-associations/test-runs/${NIL_ID}`;

      for (const route of [LIST, BY_ID]) {
        it(`${route} refuses a key without device:read with the permission message`, async () => {
          const a = await fx.actor(OrganizationMembershipRole.Owner, ['zone:read']);
          const res = await request(server).get(route).set('x-api-key', a.authKey.key).expect(403);
          expect(res.body.message).toBe(NO_PERMISSION);
        });
      }

      it(`${LIST} serves an empty page to a device:read key`, async () => {
        const a = await fx.actor(OrganizationMembershipRole.Owner, ['device:read']);
        const res = await request(server).get(LIST).set('x-api-key', a.authKey.key).expect(200);
        expect(res.body.data).toEqual([]);
      });

      it(`${BY_ID} answers not found to a device:read key`, async () => {
        const a = await fx.actor(OrganizationMembershipRole.Owner, ['device:read']);
        const res = await request(server).get(BY_ID).set('x-api-key', a.authKey.key).expect(404);
        expect(res.body.message).toBe('Test run not found');
      });
    });
  });

  describe('device event stream → /api/events/devices', () => {
    const STREAM_PATH = '/api/events/devices';

    async function openStream(apiKey: string): Promise<{ status: number; contentType: string }> {
      const { port } = server.address() as AddressInfo;
      return new Promise((resolve, reject) => {
        const req = httpRequest(
          { hostname: '127.0.0.1', port, path: STREAM_PATH, method: 'GET', headers: { 'x-api-key': apiKey } },
          (res) => {
            resolve({ status: res.statusCode ?? 0, contentType: String(res.headers['content-type'] ?? '') });
            req.destroy();
          },
        );
        req.on('error', (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ECONNRESET') reject(error);
        });
        req.end();
      });
    }

    it('blocks a key scoped to an unrelated permission → 403', async () => {
      const a = await fx.actor(OrganizationMembershipRole.Owner, ['zone:read']);

      const { status, contentType } = await openStream(a.authKey.key);

      expect(status).toBe(403);
      expect(contentType).toContain('application/json');
      await expect
        .poll(() =>
          prisma.eventLog.count({
            where: {
              organizationId: a.orgId,
              resource: 'device',
              action: 'read',
              outcome: 'DENIED',
              path: STREAM_PATH,
            },
          }),
        )
        .toBe(1);
    });

    it('allows a key scoped to device:read → 200 text/event-stream', async () => {
      const a = await fx.actor(OrganizationMembershipRole.Owner, ['device:read']);

      const { status, contentType } = await openStream(a.authKey.key);

      expect(status).toBe(200);
      expect(contentType).toContain('text/event-stream');
    });
  });
});
