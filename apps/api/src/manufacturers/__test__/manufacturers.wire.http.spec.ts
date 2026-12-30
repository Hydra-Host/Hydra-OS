// Wire behaviour of the five manufacturer routes, pinned before ts-rest leaves the hub: status, headers
// and whole bodies of every success and error answer, through the guard and the global filters of main.ts.
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, type TestingModule } from '@nestjs/testing';
import { ActiveRecordRegistry } from '@repo/active-record';
import { PRISMA_CLIENT, RBAC_CONFIG, RbacResolverService } from '@repo/auth/rbac';
import { OrganizationMembershipRole, Prisma } from '@repo/database';
import { randomUUID } from 'crypto';
import type { Server } from 'http';
import { AuthRepository } from 'src/auth/auth.repo';
import { UnifiedIdentityGuard } from 'src/auth/unified-identity.guard';
import { OperatorAudienceService } from 'src/common/authz/operator-audience';
import { OPERATOR_POLICY, type OperatorPolicy } from 'src/common/authz/operator-policy';
import { STAFF_POLICY, type StaffPolicy } from 'src/common/authz/staff-policy';
import { ContextService } from 'src/common/context/context.service';
import { GateUnavailableErrorFilter } from 'src/common/errors/gate-unavailable-error.filter';
import { HttpExceptionFilter } from 'src/common/errors/http-exception.filter';
import { LifecycleGateRejectionFilter } from 'src/common/errors/lifecycle-gate-rejection.filter';
import { PrismaKnownRequestExceptionFilter } from 'src/common/errors/prisma-known-request-exception.filter';
import { RecordNotFoundExceptionFilter } from 'src/common/errors/record-not-found-exception.filter';
import { RecordParseExceptionFilter } from 'src/common/errors/record-parse-exception.filter';
import { TenantContextRequiredExceptionFilter } from 'src/common/errors/tenant-context-required-exception.filter';
import { useExtendedQueryParser } from 'src/common/query-parser';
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
const NOW = new Date('2026-12-17T12:00:00.000Z');
const TIMESTAMP = NOW.toISOString();
const ID = '0b6f1c8e-3a0d-4c2f-9d5e-7f1a2b3c4d5e';
const MISSING_ID = 'f3c2b1a0-9e8d-4c7b-a6f5-e4d3c2b1a0f9';
const BASE = '/api/v1/manufacturers';
const JSON_TYPE = 'application/json; charset=utf-8';

const ROW = {
  id: ID,
  name: 'Dell',
  slug: 'dell',
  description: 'Servers and storage',
  createdAt: new Date('2026-09-01T00:00:00.000Z'),
  updatedAt: new Date('2026-09-02T00:00:00.000Z'),
};
const OTHER_ROW = {
  id: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  name: 'Supermicro',
  slug: 'supermicro',
  description: null,
  createdAt: new Date('2026-09-03T00:00:00.000Z'),
  updatedAt: new Date('2026-09-03T00:00:00.000Z'),
};
const DELL = {
  id: ID,
  name: 'Dell',
  slug: 'dell',
  description: 'Servers and storage',
  deviceModelCount: 2,
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-02T00:00:00.000Z',
};

const systemRoleKeys = (slug: string): string[] =>
  MAIN_APP_SYSTEM_ROLES.find((role) => role.slug === slug)?.permissions ?? [];

function memberRow(organizationId: string) {
  const now = new Date('2026-01-01T00:00:00.000Z');
  return {
    id: `member-${organizationId}`,
    userId: USER_ID,
    organizationId,
    role: OrganizationMembershipRole.Owner,
    assignedRoleId: 'owner',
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

function uniqueViolation() {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`name`)', {
    code: 'P2002',
    clientVersion: 'test',
  });
}

function errorBody(statusCode: number, path: string, message: string, error: string) {
  return { statusCode, timestamp: TIMESTAMP, path, message, error };
}

function unauthorized(path: string) {
  return errorBody(401, path, 'Unauthorized', 'Unauthorized');
}

function forbidden(path: string) {
  return errorBody(403, path, 'You do not have permission to perform this action', 'Forbidden');
}

type Part = 'params' | 'query' | 'body';
type Issue = Record<string, unknown> & {
  message: string;
  path: (string | number)[];
};

function invalid(path: string, part: Part, issue: Issue) {
  const message = `Request validation failed: ${[part, ...issue.path].join('.')}: ${issue.message}`;
  return errorBody(400, path, message, 'Bad Request');
}

const BAD_UUID: Issue = {
  validation: 'uuid',
  code: 'invalid_string',
  message: 'Invalid uuid',
  path: ['id'],
};
const BAD_SLUG: Issue = {
  validation: 'regex',
  code: 'invalid_string',
  message: 'Slug must use lowercase letters, numbers, and single hyphens',
  path: ['slug'],
};
const BLANK_NAME: Issue = {
  code: 'too_small',
  minimum: 1,
  type: 'string',
  inclusive: true,
  exact: false,
  message: 'String must contain at least 1 character(s)',
  path: ['name'],
};
const wrongType = (field: string, expected: string, received: string): Issue => ({
  code: 'invalid_type',
  expected,
  received,
  message: received === 'undefined' ? 'Required' : `Expected ${expected}, received ${received}`,
  path: [field],
});

describe('manufacturer routes wire behaviour (HTTP)', () => {
  let app: INestApplication;
  let server: Server;

  const manufacturer = {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };
  const deviceModel = { count: vi.fn(), groupBy: vi.fn() };

  beforeAll(async () => {
    const operatorPolicy: OperatorPolicy = {
      isInstanceOperator: (org) => org.isInstanceOperator === true,
    };
    const staffPolicy: StaffPolicy = {
      staffOrganizationId: () => null,
      isStaff: () => false,
    };
    const rbacPrisma = {
      rolePermission: {
        findMany: vi.fn(async () =>
          systemRoleKeys('owner').map((key) => {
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
      },
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [ManufacturersController],
      providers: [
        ManufacturersService,
        ContextService,
        RbacResolverService,
        { provide: PRISMA_CLIENT, useValue: rbacPrisma },
        {
          provide: RBAC_CONFIG,
          useValue: { permissions: HUB_APP_PERMISSIONS, systemRoles: [] },
        },
        { provide: OPERATOR_POLICY, useValue: operatorPolicy },
        { provide: STAFF_POLICY, useValue: staffPolicy },
        {
          provide: OperatorAudienceService,
          useValue: new OperatorAudienceService(operatorPolicy, staffPolicy),
        },
        { provide: APP_GUARD, useClass: UnifiedIdentityGuard },
        { provide: 'AUTH_CLIENT', useValue: authClient },
        {
          provide: AuthRepository,
          useValue: {
            findOrganizationMember: vi.fn(async (_user: string, org: string) => memberRow(org)),
            findStrictSsoGate: vi.fn().mockResolvedValue(null),
          },
        },
        {
          provide: PrismaClient,
          useValue: {
            user: { findUnique: vi.fn().mockResolvedValue(USER_ROW) },
            deviceModel,
          },
        },
        { provide: ConfigService, useValue: { get: vi.fn() } },
        {
          provide: 'LoggerServiceUnifiedIdentityGuard',
          useValue: { warn: vi.fn(), error: vi.fn(), log: vi.fn() },
        },
      ],
    }).compile();

    const contextService = moduleRef.get(ContextService);
    app = moduleRef.createNestApplication<NestExpressApplication>();
    useExtendedQueryParser(app as NestExpressApplication);
    app.use((_req: unknown, _res: unknown, next: () => void) => {
      contextService.run({ requestId: randomUUID() }, next);
    });
    app.useGlobalFilters(
      new TenantContextRequiredExceptionFilter(),
      new RecordNotFoundExceptionFilter(),
      new RecordParseExceptionFilter(),
      new PrismaKnownRequestExceptionFilter(),
      new LifecycleGateRejectionFilter(),
      new GateUnavailableErrorFilter(),
      new HttpExceptionFilter(),
    );
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    ActiveRecordRegistry.configureForTest({ manufacturer, deviceModel }, null);
    manufacturer.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === ID ? ROW : null,
    );
    manufacturer.findFirst.mockResolvedValue(null);
    manufacturer.findMany.mockResolvedValue([ROW]);
    manufacturer.count.mockResolvedValue(1);
    manufacturer.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      ...ROW,
      ...data,
      description: data.description ?? null,
      createdAt: NOW,
      updatedAt: NOW,
    }));
    manufacturer.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      ...ROW,
      ...data,
      updatedAt: NOW,
    }));
    manufacturer.delete.mockResolvedValue(ROW);
    deviceModel.count.mockResolvedValue(0);
    deviceModel.groupBy.mockImplementation(async ({ where }: { where: { manufacturerId: { in: string[] } } }) =>
      where.manufacturerId.in.includes(ID) ? [{ manufacturerId: ID, _count: { _all: 2 } }] : [],
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  const operator = { cookie: `session=${OPERATOR_ORG}` };
  const tenant = { cookie: `session=${TENANT_ORG}` };

  describe('GET /api/v1/manufacturers', () => {
    it('answers 200 with the default page', async () => {
      const res = await request(server).get(BASE).set(tenant);

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual({
        data: [DELL],
        meta: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 },
      });
      expect(manufacturer.findMany).toHaveBeenCalledWith({
        where: {},
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip: 0,
        take: 50,
      });
    });

    it('pages, sorts and searches as the query asks', async () => {
      manufacturer.findMany.mockResolvedValue([OTHER_ROW]);
      manufacturer.count.mockResolvedValue(3);

      const res = await request(server)
        .get(BASE)
        .query({
          page: '2',
          pageSize: '1',
          sort: 'createdAt:desc,slug',
          search: 'micro',
        })
        .set(tenant);

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual({
        data: [
          {
            id: OTHER_ROW.id,
            name: 'Supermicro',
            slug: 'supermicro',
            description: null,
            deviceModelCount: 0,
            createdAt: '2026-09-03T00:00:00.000Z',
            updatedAt: '2026-09-03T00:00:00.000Z',
          },
        ],
        meta: { page: 2, pageSize: 1, totalItems: 3, totalPages: 3 },
      });
      expect(manufacturer.findMany).toHaveBeenCalledWith({
        where: {
          AND: [
            {
              OR: [
                { name: { contains: 'micro', mode: 'insensitive' } },
                { slug: { contains: 'micro', mode: 'insensitive' } },
                { description: { contains: 'micro', mode: 'insensitive' } },
              ],
            },
          ],
        },
        orderBy: [{ createdAt: 'desc' }, { slug: 'asc' }, { name: 'asc' }, { id: 'asc' }],
        skip: 1,
        take: 1,
      });
    });

    it('drops unknown sort fields, unknown filters and unknown query keys and still answers 200', async () => {
      const res = await request(server)
        .get(BASE)
        .query({ sort: 'colour:desc', filters: 'colour:eq:red', colour: 'red' })
        .set(tenant);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        data: [DELL],
        meta: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 },
      });
      expect(manufacturer.findMany).toHaveBeenCalledWith({
        where: {},
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip: 0,
        take: 50,
      });
    });

    it('answers 200 with an empty page past the last one', async () => {
      manufacturer.findMany.mockResolvedValue([]);
      manufacturer.count.mockResolvedValue(1);

      const res = await request(server).get(BASE).query({ page: '5' }).set(tenant);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        data: [],
        meta: { page: 5, pageSize: 50, totalItems: 1, totalPages: 1 },
      });
    });

    it.each<[string, Record<string, string>, Issue]>([
      [
        'page=0',
        { page: '0' },
        {
          code: 'too_small',
          minimum: 1,
          type: 'number',
          inclusive: true,
          exact: false,
          message: 'Number must be greater than or equal to 1',
          path: ['page'],
        },
      ],
      ['page=abc', { page: 'abc' }, wrongType('page', 'number', 'nan')],
      [
        'pageSize=101',
        { pageSize: '101' },
        {
          code: 'too_big',
          maximum: 100,
          type: 'number',
          inclusive: true,
          exact: false,
          message: 'Number must be less than or equal to 100',
          path: ['pageSize'],
        },
      ],
      ['pageSize=1.5', { pageSize: '1.5' }, wrongType('pageSize', 'integer', 'float')],
    ])('answers 400 to %s', async (_label, query, issue) => {
      const res = await request(server).get(BASE).query(query).set(tenant);

      expect(res.status).toBe(400);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual(invalid(`${BASE}?${new URLSearchParams(query)}`, 'query', issue));
      expect(manufacturer.findMany).not.toHaveBeenCalled();
    });

    it('answers 401 without a session', async () => {
      const res = await request(server).get(BASE);

      expect(res.status).toBe(401);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual(unauthorized(BASE));
    });

    it('answers 401, not 400, to an invalid query without a session', async () => {
      const res = await request(server).get(BASE).query({ page: '0' });

      expect(res.status).toBe(401);
      expect(res.body).toEqual(unauthorized(`${BASE}?page=0`));
    });
  });

  describe('GET /api/v1/manufacturers/:id', () => {
    it('answers 200 with the manufacturer', async () => {
      const res = await request(server).get(`${BASE}/${ID}`).set(tenant);

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual(DELL);
    });

    it('answers 400 to an id that is not a UUID', async () => {
      const res = await request(server).get(`${BASE}/not-a-uuid`).set(tenant);

      expect(res.status).toBe(400);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual(invalid(`${BASE}/not-a-uuid`, 'params', BAD_UUID));
    });

    it('answers 401 without a session', async () => {
      const res = await request(server).get(`${BASE}/${ID}`);

      expect(res.status).toBe(401);
      expect(res.body).toEqual(unauthorized(`${BASE}/${ID}`));
    });

    it('answers 401, not 400, to a bad id without a session', async () => {
      const res = await request(server).get(`${BASE}/not-a-uuid`);

      expect(res.status).toBe(401);
      expect(res.body).toEqual(unauthorized(`${BASE}/not-a-uuid`));
    });

    it('answers 404 to an id that does not exist', async () => {
      const res = await request(server).get(`${BASE}/${MISSING_ID}`).set(tenant);

      expect(res.status).toBe(404);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual(errorBody(404, `${BASE}/${MISSING_ID}`, 'Manufacturer not found', 'Not Found'));
    });
  });

  describe('POST /api/v1/manufacturers', () => {
    it('answers 201 with the created manufacturer and derives the slug from the name', async () => {
      const res = await request(server).post(BASE).set(operator).send({ name: '  Dell  ', description: ' Servers ' });

      expect(res.status).toBe(201);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual({
        ...DELL,
        description: 'Servers',
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      });
      expect(manufacturer.create).toHaveBeenCalledWith({
        data: { name: 'Dell', slug: 'dell', description: 'Servers' },
      });
    });

    it('keeps an explicit slug', async () => {
      const res = await request(server).post(BASE).set(operator).send({ name: 'Dell', slug: 'dell-emc' });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        ...DELL,
        slug: 'dell-emc',
        description: null,
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      });
    });

    it.each<[string, object, Issue]>([
      ['a missing name', {}, wrongType('name', 'string', 'undefined')],
      ['a blank name', { name: '   ' }, BLANK_NAME],
      ['a name of the wrong type', { name: 42 }, wrongType('name', 'string', 'number')],
      ['a slug that is not kebab-case', { name: 'Dell', slug: 'Dell EMC' }, BAD_SLUG],
      [
        'a description of the wrong type',
        { name: 'Dell', description: 7 },
        wrongType('description', 'string', 'number'),
      ],
    ])('answers 400 to %s', async (_label, body, issue) => {
      const res = await request(server).post(BASE).set(operator).send(body);

      expect(res.status).toBe(400);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual(invalid(BASE, 'body', issue));
      expect(manufacturer.create).not.toHaveBeenCalled();
    });

    it('answers 400 to a name that slugifies to nothing', async () => {
      const res = await request(server).post(BASE).set(operator).send({ name: '!!!' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        errorBody(400, BASE, 'Manufacturer name "!!!" produces an empty slug; supply one explicitly', 'Bad Request'),
      );
      expect(manufacturer.create).not.toHaveBeenCalled();
    });

    it('answers 401 without a session', async () => {
      const res = await request(server).post(BASE).send({ name: 'Dell' });

      expect(res.status).toBe(401);
      expect(res.body).toEqual(unauthorized(BASE));
    });

    it('answers 401, not 400, to an invalid body without a session', async () => {
      const res = await request(server).post(BASE).send({});

      expect(res.status).toBe(401);
      expect(res.body).toEqual(unauthorized(BASE));
    });

    it('answers 403 to a tenant Owner', async () => {
      const res = await request(server).post(BASE).set(tenant).send({ name: 'Dell' });

      expect(res.status).toBe(403);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual(forbidden(BASE));
      expect(manufacturer.create).not.toHaveBeenCalled();
    });

    it('answers 409 to a name already taken, whatever its case', async () => {
      manufacturer.findFirst.mockResolvedValueOnce(ROW);

      const res = await request(server).post(BASE).set(operator).send({ name: 'DELL' });

      expect(res.status).toBe(409);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual(errorBody(409, BASE, 'A manufacturer with this name already exists', 'Conflict'));
      expect(manufacturer.findFirst).toHaveBeenCalledWith({ where: { name: { equals: 'DELL', mode: 'insensitive' } } });
      expect(manufacturer.create).not.toHaveBeenCalled();
    });

    it('answers 409 to a slug already taken', async () => {
      manufacturer.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(ROW);

      const res = await request(server).post(BASE).set(operator).send({ name: 'Dell Inc', slug: 'dell' });

      expect(res.status).toBe(409);
      expect(res.body).toEqual(errorBody(409, BASE, 'A manufacturer with this slug already exists', 'Conflict'));
      expect(manufacturer.findFirst).toHaveBeenNthCalledWith(2, { where: { slug: 'dell' } });
      expect(manufacturer.create).not.toHaveBeenCalled();
    });

    it('answers 409 when a concurrent create wins the unique index', async () => {
      manufacturer.create.mockRejectedValueOnce(uniqueViolation());

      const res = await request(server).post(BASE).set(operator).send({ name: 'Dell' });

      expect(res.status).toBe(409);
      expect(res.body).toEqual(
        errorBody(409, BASE, 'A manufacturer with this name or slug already exists', 'Conflict'),
      );
    });
  });

  describe('PATCH /api/v1/manufacturers/:id', () => {
    const path = `${BASE}/${ID}`;

    it('answers 200 with the updated manufacturer and re-derives the slug on rename', async () => {
      const res = await request(server).patch(path).set(operator).send({ name: 'Dell EMC' });

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual({
        ...DELL,
        name: 'Dell EMC',
        slug: 'dell-emc',
        updatedAt: TIMESTAMP,
      });
      expect(manufacturer.update).toHaveBeenCalledWith({
        where: { id: ID },
        data: { name: 'Dell EMC', slug: 'dell-emc' },
      });
    });

    it('clears the slug and description when they are sent as null', async () => {
      const res = await request(server).patch(path).set(operator).send({ slug: null, description: null });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ...DELL,
        slug: null,
        description: null,
        updatedAt: TIMESTAMP,
      });
      expect(manufacturer.update).toHaveBeenCalledWith({
        where: { id: ID },
        data: { slug: null, description: null },
      });
    });

    it('answers 400 to an empty body and writes nothing', async () => {
      const res = await request(server).patch(path).set(operator).send({});

      expect(res.status).toBe(400);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual(invalid(path, 'body', { message: 'At least one field is required', path: [] }));
      expect(manufacturer.update).not.toHaveBeenCalled();
    });

    it('answers 400 to an id that is not a UUID', async () => {
      const res = await request(server).patch(`${BASE}/not-a-uuid`).set(operator).send({ name: 'Dell EMC' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(invalid(`${BASE}/not-a-uuid`, 'params', BAD_UUID));
      expect(manufacturer.update).not.toHaveBeenCalled();
    });

    it.each<[string, object, Issue]>([
      ['a blank name', { name: '' }, BLANK_NAME],
      ['a name of the wrong type', { name: true }, wrongType('name', 'string', 'boolean')],
      ['a slug that is not kebab-case', { slug: 'Dell_EMC' }, BAD_SLUG],
    ])('answers 400 to %s', async (_label, body, issue) => {
      const res = await request(server).patch(path).set(operator).send(body);

      expect(res.status).toBe(400);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual(invalid(path, 'body', issue));
      expect(manufacturer.update).not.toHaveBeenCalled();
    });

    it('answers 401 without a session', async () => {
      const res = await request(server).patch(path).send({ name: 'Dell EMC' });

      expect(res.status).toBe(401);
      expect(res.body).toEqual(unauthorized(path));
    });

    it('answers 401, not 400, to an invalid request without a session', async () => {
      const res = await request(server).patch(`${BASE}/not-a-uuid`).send({ name: '' });

      expect(res.status).toBe(401);
      expect(res.body).toEqual(unauthorized(`${BASE}/not-a-uuid`));
    });

    it('answers 403 to a tenant Owner', async () => {
      const res = await request(server).patch(path).set(tenant).send({ name: 'Dell EMC' });

      expect(res.status).toBe(403);
      expect(res.body).toEqual(forbidden(path));
      expect(manufacturer.update).not.toHaveBeenCalled();
    });

    it('answers 404 to an id that does not exist', async () => {
      const res = await request(server).patch(`${BASE}/${MISSING_ID}`).set(operator).send({ name: 'Dell EMC' });

      expect(res.status).toBe(404);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual(errorBody(404, `${BASE}/${MISSING_ID}`, 'Manufacturer not found', 'Not Found'));
      expect(manufacturer.update).not.toHaveBeenCalled();
    });

    it('answers 409 to a name another manufacturer holds', async () => {
      manufacturer.findFirst.mockResolvedValueOnce(OTHER_ROW);

      const res = await request(server).patch(path).set(operator).send({ name: 'supermicro' });

      expect(res.status).toBe(409);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual(errorBody(409, path, 'A manufacturer with this name already exists', 'Conflict'));
      expect(manufacturer.findFirst).toHaveBeenCalledWith({
        where: { name: { equals: 'supermicro', mode: 'insensitive' }, id: { not: ID } },
      });
      expect(manufacturer.update).not.toHaveBeenCalled();
    });

    it('answers 409 to a slug another manufacturer holds', async () => {
      manufacturer.findFirst.mockResolvedValueOnce(OTHER_ROW);

      const res = await request(server).patch(path).set(operator).send({ slug: 'supermicro' });

      expect(res.status).toBe(409);
      expect(res.body).toEqual(errorBody(409, path, 'A manufacturer with this slug already exists', 'Conflict'));
      expect(manufacturer.findFirst).toHaveBeenCalledWith({ where: { slug: 'supermicro', id: { not: ID } } });
      expect(manufacturer.update).not.toHaveBeenCalled();
    });

    it('answers 409 when a concurrent write wins the unique index', async () => {
      manufacturer.update.mockRejectedValueOnce(uniqueViolation());

      const res = await request(server).patch(path).set(operator).send({ name: 'Dell EMC' });

      expect(res.status).toBe(409);
      expect(res.body).toEqual(
        errorBody(409, path, 'A manufacturer with this name or slug already exists', 'Conflict'),
      );
    });
  });

  describe('DELETE /api/v1/manufacturers/:id', () => {
    const path = `${BASE}/${ID}`;

    it('answers 204 with an empty body', async () => {
      const res = await request(server).delete(path).set(operator);

      expect(res.status).toBe(204);
      expect(res.headers['content-type']).toBeUndefined();
      expect(res.text).toBe('');
      expect(manufacturer.delete).toHaveBeenCalledWith({ where: { id: ID } });
    });

    it('answers 400 to an id that is not a UUID', async () => {
      const res = await request(server).delete(`${BASE}/not-a-uuid`).set(operator);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(invalid(`${BASE}/not-a-uuid`, 'params', BAD_UUID));
      expect(manufacturer.delete).not.toHaveBeenCalled();
    });

    it('answers 401 without a session', async () => {
      const res = await request(server).delete(path);

      expect(res.status).toBe(401);
      expect(res.body).toEqual(unauthorized(path));
    });

    it('answers 401, not 400, to a bad id without a session', async () => {
      const res = await request(server).delete(`${BASE}/not-a-uuid`);

      expect(res.status).toBe(401);
      expect(res.body).toEqual(unauthorized(`${BASE}/not-a-uuid`));
    });

    it('answers 403 to a tenant Owner', async () => {
      const res = await request(server).delete(path).set(tenant);

      expect(res.status).toBe(403);
      expect(res.body).toEqual(forbidden(path));
      expect(manufacturer.delete).not.toHaveBeenCalled();
    });

    it('answers 404 to an id that does not exist', async () => {
      const res = await request(server).delete(`${BASE}/${MISSING_ID}`).set(operator);

      expect(res.status).toBe(404);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual(errorBody(404, `${BASE}/${MISSING_ID}`, 'Manufacturer not found', 'Not Found'));
      expect(manufacturer.delete).not.toHaveBeenCalled();
    });

    it('answers 409 while device models name the manufacturer', async () => {
      deviceModel.count.mockResolvedValue(2);

      const res = await request(server).delete(path).set(operator);

      expect(res.status).toBe(409);
      expect(res.headers['content-type']).toBe(JSON_TYPE);
      expect(res.body).toEqual(
        errorBody(409, path, 'Manufacturer has 2 device model(s); delete or reassign them first', 'Conflict'),
      );
      expect(manufacturer.delete).not.toHaveBeenCalled();
    });
  });
});
