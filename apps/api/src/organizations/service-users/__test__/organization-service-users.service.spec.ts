import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SERVICE_USER_EMPTY_PERMISSIONS_MESSAGE } from '@repo/api-client';
import {
  EGRESS_READER_USER_EMAIL,
  OPERATOR_AUTOMATION_USER_EMAIL,
  SERVICE_USER_ORG_DISABLED_REASON,
  SERVICE_USER_PLATFORM_DISABLED_REASON,
} from '@repo/auth';
import { PRISMA_CLIENT, RBAC_CONFIG, RbacResolverService, RbacService } from '@repo/auth/rbac';
import { AuthType } from 'src/auth/identity-context';
import { OperatorAudienceService } from 'src/common/authz/operator-audience';
import { ContextService } from 'src/common/context/context.service';
import { EventLogService } from 'src/event-log/event-log.service';
import type { EventLogWrite } from 'src/event-log/event-log.types';
import { MAIN_APP_PERMISSIONS, MAIN_APP_SYSTEM_ROLES } from 'src/permissions/permissions.constants';
import { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';
import { OrganizationApiKeysService } from '../../api-keys/organization-api-keys.service';
import { SERVICE_USER_EVENTS } from '../organization-service-users.events';
import { OrganizationServiceUsersService } from '../organization-service-users.service';

vi.mock('@hydrahost/plugins-config', async (importOriginal) => {
  const { withOperatorScopeFixture } = await import('../../../../test/support/operator-scope-fixture');
  return withOperatorScopeFixture(await importOriginal<typeof import('@hydrahost/plugins-config')>());
});

const ORG_A = 'org-a';
const ORG_B = 'org-b';
const ACTOR = 'actor-1';
const PLAINTEXT = 'brk_PLAINTEXT_SECRET_VALUE';
const DAY = 24 * 60 * 60 * 1000;

interface FakeRole {
  id: string;
  name: string;
  organizationId: string | null;
  isSystem: boolean;
  archivedAt: Date | null;
  permissions: string[];
}

interface FakeUser {
  id: string;
  email: string;
  name: string | null;
  kind: 'Human' | 'Service';
  banned: boolean;
  banReason: string | null;
  banExpires: Date | null;
  emailVerified: boolean;
  createdAt: Date;
}

interface FakeMember {
  userId: string;
  organizationId: string;
  role: string;
  assignedRoleId: string;
  deletedAt: Date | null;
}

interface FakeApiKey {
  id: string;
  userId: string;
  organizationId: string | null;
  name: string | null;
  start: string | null;
  enabled: boolean;
  expiresAt: Date | null;
  createdAt: Date;
  lastRequest: Date | null;
  permissions: string | null;
}

function systemPermissions(slug: string): string[] {
  const role = MAIN_APP_SYSTEM_ROLES.find((candidate) => candidate.slug === slug);
  if (!role) throw new Error(`missing system role ${slug}`);
  return role.permissions;
}

function toRolePermissions(keys: string[]) {
  return keys.map((key) => {
    const separator = key.indexOf(':');
    return { permission: { resource: key.slice(0, separator), action: key.slice(separator + 1) } };
  });
}

const PRESENT_SLUGS = new Set(MAIN_APP_SYSTEM_ROLES.map((role) => role.slug));
const present = (slugs: string[]) => slugs.filter((slug) => PRESENT_SLUGS.has(slug));

const SYSTEM_ROLES: FakeRole[] = present(['owner', 'admin', 'operator', 'member', 'reader', 'billing']).map((slug) => ({
  id: `role-${slug}`,
  name: slug.charAt(0).toUpperCase() + slug.slice(1),
  organizationId: null,
  isSystem: true,
  archivedAt: null,
  permissions: systemPermissions(slug),
}));

function seed() {
  const created = new Date('2026-11-01T00:00:00.000Z');
  const roles = new Map<string, FakeRole>(SYSTEM_ROLES.map((role) => [role.id, role]));
  roles.set('role-custom-a', {
    id: 'role-custom-a',
    name: 'Deleter',
    organizationId: ORG_A,
    isSystem: false,
    archivedAt: null,
    permissions: ['organization:delete', 'device:read'],
  });
  roles.set('role-custom-b', {
    id: 'role-custom-b',
    name: 'Reader B',
    organizationId: ORG_B,
    isSystem: false,
    archivedAt: null,
    permissions: ['device:read'],
  });

  const user = (id: string, kind: 'Human' | 'Service', banned = false): FakeUser => ({
    id,
    email: `${id}@example.com`,
    name: id,
    kind,
    banned,
    banReason: null,
    banExpires: null,
    emailVerified: true,
    createdAt: created,
  });
  const users = new Map<string, FakeUser>(
    [
      user('su-a', 'Service'),
      user('su-a-owner', 'Service'),
      user('su-a-disabled', 'Service', true),
      user('su-b', 'Service'),
      user('human-a', 'Human'),
    ].map((entry) => [entry.id, entry]),
  );

  const members: FakeMember[] = [
    { userId: 'su-a', organizationId: ORG_A, role: 'Member', assignedRoleId: 'role-member', deletedAt: null },
    { userId: 'su-a-owner', organizationId: ORG_A, role: 'Member', assignedRoleId: 'role-owner', deletedAt: null },
    { userId: 'su-a-disabled', organizationId: ORG_A, role: 'Member', assignedRoleId: 'role-member', deletedAt: null },
    { userId: 'su-b', organizationId: ORG_B, role: 'Member', assignedRoleId: 'role-member', deletedAt: null },
    { userId: 'human-a', organizationId: ORG_A, role: 'Member', assignedRoleId: 'role-member', deletedAt: null },
  ];

  const key = (id: string, userId: string, organizationId: string, enabled = true): FakeApiKey => ({
    id,
    userId,
    organizationId,
    name: id,
    start: 'brk_ab',
    enabled,
    expiresAt: null,
    createdAt: created,
    lastRequest: null,
    permissions: JSON.stringify({ device: ['read'] }),
  });
  const apiKeys = new Map<string, FakeApiKey>(
    [
      key('key-su-a', 'su-a', ORG_A),
      key('key-su-a-off', 'su-a', ORG_A, false),
      key('key-su-a-owner', 'su-a-owner', ORG_A),
      key('key-human-a', 'human-a', ORG_A),
      key('key-su-b', 'su-b', ORG_B),
    ].map((entry) => [entry.id, entry]),
  );

  return { roles, users, members, apiKeys };
}

type Store = ReturnType<typeof seed>;

function requireRole(store: Store, id: string): FakeRole {
  const role = store.roles.get(id);
  if (!role) throw new Error(`missing role ${id}`);
  return role;
}

function requireUser(store: Store, id: string): FakeUser {
  const found = store.users.get(id);
  if (!found) throw new Error(`missing user ${id}`);
  return found;
}

function memberRow(store: Store, member: FakeMember) {
  const role = requireRole(store, member.assignedRoleId);
  const owner = requireUser(store, member.userId);
  return {
    assignedRole: { id: role.id, name: role.name, rolePermissions: toRolePermissions(role.permissions) },
    user: {
      id: owner.id,
      email: owner.email,
      name: owner.name,
      banned: owner.banned,
      banReason: owner.banReason,
      banExpires: owner.banExpires,
      createdAt: owner.createdAt,
      apiKeys: [...store.apiKeys.values()]
        .filter((entry) => entry.userId === owner.id && entry.organizationId === member.organizationId && entry.enabled)
        .map(({ id, name, start, expiresAt, createdAt, lastRequest, permissions }) => ({
          id,
          name,
          start,
          expiresAt,
          createdAt,
          lastRequest,
          permissions,
        })),
    },
  };
}

interface MemberWhere {
  organizationId?: string;
  deletedAt?: null;
  user?: { kind?: string };
}

function matchesMember(store: Store, member: FakeMember, where: MemberWhere): boolean {
  if (where.organizationId !== undefined && member.organizationId !== where.organizationId) return false;
  if (where.deletedAt === null && member.deletedAt !== null) return false;
  if (where.user?.kind !== undefined && requireUser(store, member.userId).kind !== where.user.kind) return false;
  return true;
}

function makePrisma(store: Store) {
  let nextId = 0;
  const client = {
    $executeRaw: vi.fn(async () => 0),
    organizationMemberRole: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        const role = store.roles.get(args.where.id);
        if (!role) return null;
        return {
          id: role.id,
          name: role.name,
          slug: role.id,
          organizationId: role.organizationId,
          isSystem: role.isSystem,
          archivedAt: role.archivedAt,
          rolePermissions: toRolePermissions(role.permissions),
          _count: { members: 0, invitations: 0 },
        };
      }),
    },
    rolePermission: {
      findMany: vi.fn(async (args: { where: { roleId: string } }) => {
        const role = store.roles.get(args.where.roleId);
        return role ? toRolePermissions(role.permissions) : [];
      }),
    },
    user: {
      create: vi.fn(
        async (args: { data: Omit<FakeUser, 'id' | 'banned' | 'banReason' | 'banExpires' | 'createdAt'> }) => {
          nextId += 1;
          const created: FakeUser = {
            ...args.data,
            id: `su-new-${nextId}`,
            banned: false,
            banReason: null,
            banExpires: null,
            createdAt: new Date('2026-11-13T00:00:00.000Z'),
          };
          store.users.set(created.id, created);
          return { id: created.id };
        },
      ),
      update: vi.fn(
        async (args: { where: { id: string }; data: Pick<FakeUser, 'banned' | 'banReason' | 'banExpires'> }) => {
          const existing = requireUser(store, args.where.id);
          Object.assign(existing, args.data);
          return existing;
        },
      ),
      updateMany: vi.fn(
        async (args: {
          where: Pick<FakeUser, 'id' | 'banned' | 'banReason' | 'banExpires'>;
          data: Pick<FakeUser, 'banned' | 'banReason' | 'banExpires'>;
        }) => {
          const existing = store.users.get(args.where.id);
          const { banned, banReason, banExpires } = args.where;
          if (existing?.banned !== banned || existing.banReason !== banReason || existing.banExpires !== banExpires) {
            return { count: 0 };
          }
          Object.assign(existing, args.data);
          return { count: 1 };
        },
      ),
    },
    member: {
      create: vi.fn(async (args: { data: Omit<FakeMember, 'deletedAt'> }) => {
        const created: FakeMember = { ...args.data, deletedAt: null };
        store.members.push(created);
        return created;
      }),
      findUnique: vi.fn(
        async (args: {
          where: { userId_organizationId: { userId: string; organizationId: string } } & MemberWhere;
        }) => {
          const { userId, organizationId } = args.where.userId_organizationId;
          const member = store.members.find(
            (candidate) =>
              candidate.userId === userId &&
              candidate.organizationId === organizationId &&
              matchesMember(store, candidate, args.where),
          );
          return member ? memberRow(store, member) : null;
        },
      ),
      update: vi.fn(
        async (args: {
          where: { userId_organizationId: { userId: string; organizationId: string } };
          data: { deletedAt: Date };
        }) => {
          const { userId, organizationId } = args.where.userId_organizationId;
          const member = store.members.find(
            (candidate) => candidate.userId === userId && candidate.organizationId === organizationId,
          );
          if (!member) throw new Error('missing member');
          member.deletedAt = args.data.deletedAt;
          return member;
        },
      ),
      findFirst: vi.fn(async (args: { where: { userId: string } & MemberWhere }) => {
        const member = store.members.find(
          (candidate) => candidate.userId === args.where.userId && matchesMember(store, candidate, args.where),
        );
        return member ? { assignedRoleId: member.assignedRoleId } : null;
      }),
      findMany: vi.fn(async (args: { where: MemberWhere }) =>
        store.members
          .filter((member) => matchesMember(store, member, args.where))
          .map((member) => memberRow(store, member)),
      ),
      count: vi.fn(
        async (args: { where: MemberWhere }) =>
          store.members.filter((member) => matchesMember(store, member, args.where)).length,
      ),
    },
    apiKey: {
      update: vi.fn(async (args: { where: { id: string }; data: { organizationId: string } }) => {
        const existing = store.apiKeys.get(args.where.id);
        if (!existing) throw new Error('missing key');
        existing.organizationId = args.data.organizationId;
        return existing;
      }),
      findUnique: vi.fn(async (args: { where: { id: string; userId: string; organizationId: string } }) => {
        const existing = store.apiKeys.get(args.where.id);
        if (
          !existing ||
          existing.userId !== args.where.userId ||
          existing.organizationId !== args.where.organizationId
        ) {
          return null;
        }
        return { id: existing.id, name: existing.name };
      }),
      findMany: vi.fn(async (args: { where: { userId: string; organizationId: string } }) =>
        [...store.apiKeys.values()]
          .filter((entry) => entry.userId === args.where.userId && entry.organizationId === args.where.organizationId)
          .map(({ id }) => ({ id })),
      ),
      deleteMany: vi.fn(async (args: { where: { userId: string; organizationId: string } }) => {
        const doomed = [...store.apiKeys.values()].filter(
          (entry) => entry.userId === args.where.userId && entry.organizationId === args.where.organizationId,
        );
        for (const entry of doomed) store.apiKeys.delete(entry.id);
        return { count: doomed.length };
      }),
      delete: vi.fn(async (args: { where: { id: string } }) => {
        store.apiKeys.delete(args.where.id);
        return {};
      }),
    },
  };
  return { ...client, $transaction: vi.fn(async (fn: (tx: typeof client) => Promise<unknown>) => fn(client)) };
}

function makeAuthClient(store: Store) {
  return {
    api: {
      createApiKey: vi.fn(
        async (args: { body: { name: string; userId: string; expiresIn?: number; permissions?: unknown } }) => {
          const now = new Date('2026-11-13T00:00:00.000Z');
          const expiresAt =
            args.body.expiresIn === undefined ? null : new Date(now.getTime() + args.body.expiresIn * 1000);
          store.apiKeys.set('key-minted', {
            id: 'key-minted',
            userId: args.body.userId,
            organizationId: null,
            name: args.body.name,
            start: 'brk_PL',
            enabled: true,
            expiresAt,
            createdAt: now,
            lastRequest: null,
            permissions: args.body.permissions === undefined ? null : JSON.stringify(args.body.permissions),
          });
          return {
            id: 'key-minted',
            name: args.body.name,
            start: 'brk_PL',
            prefix: 'brk_',
            key: PLAINTEXT,
            referenceId: args.body.userId,
            enabled: true,
            expiresAt,
            createdAt: now,
            updatedAt: now,
            requestCount: 0,
            remaining: null,
            lastRequest: null,
            metadata: null,
            permissions: args.body.permissions,
          };
        },
      ),
      deleteApiKey: vi.fn(async () => ({ success: false })),
    },
  };
}

interface Intent {
  id: string;
  resource: string;
  action: string;
  denied: boolean;
  finalized: boolean;
}

class FakeContext {
  authType: AuthType = AuthType.Session;
  userId = ACTOR;
  organizationId = ORG_A;
  permissions: ReadonlySet<string> = new Set();
  requestId = 'req-1';
  isOperatorAudience = false;
  intents: Intent[] = [];

  get requireIdentity(): { authType: AuthType } {
    return { authType: this.authType };
  }

  hasPermission(resource: string, action: string): boolean {
    return this.permissions.has(`${resource}:${action}`);
  }

  pushIntent(resource: string, action: string, denied: boolean): string {
    const id = `intent-${this.intents.length + 1}`;
    this.intents.push({ id, resource, action, denied, finalized: false });
    return id;
  }

  requirePermission(resource: string, action: string): string {
    const denied = !this.hasPermission(resource, action);
    const handle = this.pushIntent(resource, action, denied);
    if (denied) throw new ForbiddenException('You do not have permission to perform this action');
    return handle;
  }

  finalizeIntents(handles: readonly string[]): void {
    for (const intent of this.intents) {
      if (handles.includes(intent.id)) intent.finalized = true;
    }
  }

  actorFields() {
    return {
      actorType: this.authType === AuthType.ApiKey ? 'API' : 'UI',
      actorId: this.userId,
      actorLabel: 'actor@example.com',
      apiKeyId: null,
      apiKeyLabel: null,
    };
  }

  requestFields() {
    return { method: 'POST', path: '/api/v1/organizations/service-users', ipAddress: null, userAgent: 'vitest' };
  }

  buildAuditPayload() {
    return { triggeredBy: this.userId, triggeredByEmail: 'actor@example.com', organizationId: this.organizationId };
  }
}

async function harness(actor: { slug: string; authType?: AuthType }) {
  const store = seed();
  const prisma = makePrisma(store);
  const authClient = makeAuthClient(store);
  const writes: EventLogWrite[] = [];
  const eventLog = {
    record: vi.fn(async (write: EventLogWrite) => {
      writes.push(write);
    }),
    recordInTransaction: vi.fn(async (_tx: unknown, write: EventLogWrite) => {
      writes.push(write);
    }),
  };
  const logger = makeLogger();
  const context = new FakeContext();
  context.authType = actor.authType ?? AuthType.Session;
  context.permissions = new Set(systemPermissions(actor.slug));

  const moduleRef = await Test.createTestingModule({
    providers: [
      OrganizationServiceUsersService,
      OrganizationApiKeysService,
      RbacService,
      RbacResolverService,
      { provide: ContextService, useValue: context },
      { provide: OperatorAudienceService, useValue: { resolvesOperatorScope: () => false } },
      { provide: PrismaClient, useValue: prisma },
      { provide: PRISMA_CLIENT, useValue: prisma },
      { provide: RBAC_CONFIG, useValue: { permissions: MAIN_APP_PERMISSIONS, systemRoles: MAIN_APP_SYSTEM_ROLES } },
      { provide: 'AUTH_CLIENT', useValue: authClient },
      { provide: EventLogService, useValue: eventLog },
      { provide: `LoggerService${OrganizationServiceUsersService.name}`, useValue: logger },
      { provide: `LoggerService${OrganizationApiKeysService.name}`, useValue: logger },
    ],
  }).compile();

  return {
    service: moduleRef.get(OrganizationServiceUsersService),
    store,
    prisma,
    authClient,
    writes,
    logger,
    context,
  };
}

const ORG_DISABLED_REASON = SERVICE_USER_ORG_DISABLED_REASON;
const PLATFORM_DISABLED_REASON = SERVICE_USER_PLATFORM_DISABLED_REASON;
const NON_MANAGERS = present(['member', 'operator', 'reader', 'billing']);
const mint = { name: 'ci', expiresIn: 30 * DAY, permissions: ['device:read'] };

function makeLogger() {
  return { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() };
}

function loggedText(logger: ReturnType<typeof makeLogger>): string {
  return [...logger.log.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls]
    .map((call) => JSON.stringify(call))
    .join('\n');
}

describe('OrganizationServiceUsersService.listServiceUsers', () => {
  it('lists only the active organization’s service users with their role, status and enabled keys', async () => {
    const { service } = await harness({ slug: 'owner' });

    const result = await service.listServiceUsers({ page: 1 });

    expect(result.data.map((entry) => entry.id).sort()).toEqual(['su-a', 'su-a-disabled', 'su-a-owner']);
    const ci = result.data.find((entry) => entry.id === 'su-a');
    expect(ci).toMatchObject({ role: 'Member', roleId: 'role-member', disabled: false });
    expect(ci?.apiKeys.map((entry) => entry.id)).toEqual(['key-su-a']);
    expect(result.data.find((entry) => entry.id === 'su-a-disabled')?.disabled).toBe(true);
    expect(result.meta.totalItems).toBe(3);
  });

  it.each([
    [
      'an explicit scope',
      JSON.stringify({ device: ['read', 'update'], zone: ['read'] }),
      ['device:read', 'device:update', 'zone:read'],
    ],
    ['an inherited scope', null, null],
    ['an empty scope', JSON.stringify({}), null],
    ['a malformed scope', 'not json', []],
  ])('reports %s as the key’s permissions', async (_label, stored, expected) => {
    const { service, store } = await harness({ slug: 'owner' });
    const key = store.apiKeys.get('key-su-a');
    if (!key) throw new Error('fixture key missing');
    key.permissions = stored;

    const result = await service.listServiceUsers({ page: 1 });

    expect(result.data.find((entry) => entry.id === 'su-a')?.apiKeys[0]?.permissions).toEqual(expected);
  });

  it('lets a Member, who derives every read, list service users', async () => {
    const { service } = await harness({ slug: 'member' });

    await expect(service.listServiceUsers({ page: 1 })).resolves.toMatchObject({ meta: { totalItems: 3 } });
  });

  it.each(present(['reader', 'billing']))('refuses a %s with 403', async (slug) => {
    const { service } = await harness({ slug });

    await expect(service.listServiceUsers({ page: 1 })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('shows mixed tenant and operator roles by name while redacting pure operator roles', async () => {
    const { service, store } = await harness({ slug: 'owner' });
    store.roles.set('role-operator-scope', {
      id: 'role-operator-scope',
      name: 'Ops Reader',
      organizationId: ORG_A,
      isSystem: false,
      archivedAt: null,
      permissions: ['device:read', 'fixture-ops:read'],
    });
    store.roles.set('role-operator-only', {
      id: 'role-operator-only',
      name: 'Hidden Ops',
      organizationId: ORG_A,
      isSystem: false,
      archivedAt: null,
      permissions: ['fixture-ops:read'],
    });
    const member = store.members.find((entry) => entry.userId === 'su-a');
    const ownerMember = store.members.find((entry) => entry.userId === 'su-a-owner');
    if (!member || !ownerMember) throw new Error('fixture member missing');
    member.assignedRoleId = 'role-operator-scope';
    ownerMember.assignedRoleId = 'role-operator-only';

    const result = await service.listServiceUsers({ page: 1 });

    expect(result.data.find((entry) => entry.id === 'su-a')).toMatchObject({
      role: 'Ops Reader',
      roleId: 'role-operator-scope',
    });
    expect(result.data.find((entry) => entry.id === 'su-a-owner')).toMatchObject({
      role: 'Hidden Ops',
      roleId: null,
    });
  });
});

describe('OrganizationServiceUsersService.createServiceUser', () => {
  it('creates a passwordless service identity with one membership in the active organization', async () => {
    const { service, store, writes, context } = await harness({ slug: 'owner' });

    const created = await service.createServiceUser({ name: 'ci-runner', roleId: 'role-member' });

    const user = requireUser(store, created.id);
    expect(user).toMatchObject({
      kind: 'Service',
      name: 'ci-runner',
      emailVerified: true,
      createdByUserId: ACTOR,
    });
    expect(user.email).toMatch(/^service\+[0-9a-f-]+@service-users\.invalid$/);
    expect(store.members.filter((member) => member.userId === created.id)).toEqual([
      { userId: created.id, organizationId: ORG_A, role: 'Member', assignedRoleId: 'role-member', deletedAt: null },
    ]);
    expect(created).toMatchObject({
      name: 'ci-runner',
      role: 'Member',
      roleId: 'role-member',
      disabled: false,
      apiKeys: [],
    });
    expect(writes).toEqual([
      expect.objectContaining({
        organizationId: ORG_A,
        tier: 'EVIDENCE',
        durability: 'ATOMIC',
        actionKey: SERVICE_USER_EVENTS.created.actionKey,
        targetId: created.id,
        outcome: 'SUCCEEDED',
      }),
    ]);
    expect(context.intents).toEqual([
      expect.objectContaining({ resource: 'service-user', action: 'manage', denied: false, finalized: true }),
    ]);
  });

  it('lets an Admin create one with a role inside the Admin’s own permissions', async () => {
    const { service } = await harness({ slug: 'admin' });

    await expect(service.createServiceUser({ name: 'ci', roleId: 'role-operator' })).resolves.toMatchObject({
      role: 'Operator',
    });
  });

  it('refuses API-key auth with 403 and records a denied intent', async () => {
    const { service, store, writes, context } = await harness({ slug: 'owner', authType: AuthType.ApiKey });
    const before = store.users.size;

    await expect(service.createServiceUser({ name: 'ci', roleId: 'role-member' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );

    expect(store.users.size).toBe(before);
    expect(writes).toEqual([]);
    expect(context.intents).toEqual([
      expect.objectContaining({ resource: 'service-user', action: 'manage', denied: true }),
    ]);
  });

  it.each(NON_MANAGERS)('refuses a %s with 403', async (slug) => {
    const { service, store } = await harness({ slug });
    const before = store.users.size;

    await expect(service.createServiceUser({ name: 'ci', roleId: 'role-reader' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(store.users.size).toBe(before);
  });

  it('refuses an Admin assigning the owner-capable Owner role', async () => {
    const { service, store } = await harness({ slug: 'admin' });
    const before = store.users.size;

    await expect(service.createServiceUser({ name: 'ci', roleId: 'role-owner' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(store.users.size).toBe(before);
  });

  it('lets an owner-capable Owner assign the Owner role', async () => {
    const { service } = await harness({ slug: 'owner' });

    await expect(service.createServiceUser({ name: 'root-bot', roleId: 'role-owner' })).resolves.toMatchObject({
      role: 'Owner',
    });
  });

  it('refuses a role carrying a permission the actor does not hold', async () => {
    const { service } = await harness({ slug: 'admin' });

    await expect(service.createServiceUser({ name: 'ci', roleId: 'role-custom-a' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it.each(['role-custom-b', 'role-missing'])(
    'answers 404 for role %s that the organization cannot see',
    async (roleId) => {
      const { service } = await harness({ slug: 'owner' });

      await expect(service.createServiceUser({ name: 'ci', roleId })).rejects.toBeInstanceOf(NotFoundException);
    },
  );
});

describe('OrganizationServiceUsersService.disableServiceUser', () => {
  it('bans the service user, records the event and reports it disabled', async () => {
    const { service, store, writes } = await harness({ slug: 'admin' });

    const disabled = await service.disableServiceUser('su-a');

    expect(disabled.disabled).toBe(true);
    expect(disabled.canEnable).toBe(true);
    expect(requireUser(store, 'su-a')).toMatchObject({
      banned: true,
      banReason: ORG_DISABLED_REASON,
      banExpires: null,
    });
    expect(writes).toEqual([
      expect.objectContaining({
        actionKey: SERVICE_USER_EVENTS.disabled.actionKey,
        durability: 'ATOMIC',
        targetId: 'su-a',
      }),
    ]);
  });

  it('leaves an already disabled service user alone', async () => {
    const { service, writes } = await harness({ slug: 'owner' });

    await expect(service.disableServiceUser('su-a-disabled')).resolves.toMatchObject({ disabled: true });
    expect(writes).toEqual([]);
  });

  it.each([
    ['another organization’s service user', 'su-b'],
    ['a human member', 'human-a'],
    ['an unknown id', 'nobody'],
  ])('answers 404 for %s', async (_label, id) => {
    const { service, store } = await harness({ slug: 'owner' });

    await expect(service.disableServiceUser(id)).rejects.toBeInstanceOf(NotFoundException);
    expect(store.users.get(id)?.banned ?? false).toBe(false);
  });

  it.each([OPERATOR_AUTOMATION_USER_EMAIL, EGRESS_READER_USER_EMAIL])(
    'answers 409 for the platform-managed service user %s and does not ban it',
    async (email) => {
      const { service, store, writes } = await harness({ slug: 'owner' });
      Object.assign(requireUser(store, 'su-a'), { email });

      await expect(service.disableServiceUser('su-a')).rejects.toBeInstanceOf(ConflictException);

      expect(requireUser(store, 'su-a').banned).toBe(false);
      expect(writes).toEqual([]);
    },
  );

  it('refuses API-key auth with 403', async () => {
    const { service, store } = await harness({ slug: 'admin', authType: AuthType.ApiKey });

    await expect(service.disableServiceUser('su-a')).rejects.toBeInstanceOf(ForbiddenException);
    expect(requireUser(store, 'su-a').banned).toBe(false);
  });

  it.each(NON_MANAGERS)('refuses a %s with 403', async (slug) => {
    const { service } = await harness({ slug });

    await expect(service.disableServiceUser('su-a')).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('OrganizationServiceUsersService.enableServiceUser', () => {
  it('clears the organization’s own disable, records the event and reports it active', async () => {
    const { service, store, writes, context } = await harness({ slug: 'admin' });
    Object.assign(requireUser(store, 'su-a-disabled'), { banReason: ORG_DISABLED_REASON });

    const enabled = await service.enableServiceUser('su-a-disabled');

    expect(enabled).toMatchObject({ disabled: false, canEnable: false });
    expect(requireUser(store, 'su-a-disabled')).toMatchObject({ banned: false, banReason: null, banExpires: null });
    expect(writes).toEqual([
      expect.objectContaining({
        actionKey: SERVICE_USER_EVENTS.enabled.actionKey,
        durability: 'ATOMIC',
        targetId: 'su-a-disabled',
      }),
    ]);
    expect(context.intents).toEqual([
      expect.objectContaining({ resource: 'service-user', action: 'manage', denied: false, finalized: true }),
    ]);
  });

  it('reports a disabled service user as enableable only when the organization disabled it', async () => {
    const { service, store } = await harness({ slug: 'owner' });
    Object.assign(requireUser(store, 'su-a-disabled'), { banReason: ORG_DISABLED_REASON });
    Object.assign(requireUser(store, 'su-a-owner'), { banned: true, banReason: PLATFORM_DISABLED_REASON });

    const { data } = await service.listServiceUsers({ page: 1 });

    expect(Object.fromEntries(data.map((entry) => [entry.id, entry.canEnable]))).toEqual({
      'su-a': false,
      'su-a-disabled': true,
      'su-a-owner': false,
    });
  });

  it('leaves an active service user alone', async () => {
    const { service, writes } = await harness({ slug: 'owner' });

    await expect(service.enableServiceUser('su-a')).resolves.toMatchObject({ disabled: false });
    expect(writes).toEqual([]);
  });

  it.each([
    ['the platform', PLATFORM_DISABLED_REASON],
    ['an unrecorded reason', null],
    ['a platform ban', 'Abuse report'],
  ])('answers 409 and keeps the ban when it came from %s', async (_label, banReason) => {
    const { service, store, writes } = await harness({ slug: 'owner' });
    Object.assign(requireUser(store, 'su-a-disabled'), { banReason });

    await expect(service.enableServiceUser('su-a-disabled')).rejects.toBeInstanceOf(ConflictException);

    expect(requireUser(store, 'su-a-disabled')).toMatchObject({ banned: true, banReason });
    expect(writes).toEqual([]);
  });

  it('answers 409 for a ban with an expiry, which the hub never sets', async () => {
    const { service, store } = await harness({ slug: 'owner' });
    Object.assign(requireUser(store, 'su-a-disabled'), {
      banReason: ORG_DISABLED_REASON,
      banExpires: new Date(Date.now() + DAY),
    });

    await expect(service.enableServiceUser('su-a-disabled')).rejects.toBeInstanceOf(ConflictException);
    expect(requireUser(store, 'su-a-disabled').banned).toBe(true);
  });

  it('answers 409 and records nothing when the ban changes between the read and the update', async () => {
    const { service, store, prisma, writes } = await harness({ slug: 'owner' });
    Object.assign(requireUser(store, 'su-a-disabled'), { banReason: ORG_DISABLED_REASON });
    prisma.user.updateMany.mockImplementationOnce(async () => {
      Object.assign(requireUser(store, 'su-a-disabled'), { banReason: PLATFORM_DISABLED_REASON });
      return { count: 0 };
    });

    await expect(service.enableServiceUser('su-a-disabled')).rejects.toBeInstanceOf(ConflictException);

    expect(requireUser(store, 'su-a-disabled')).toMatchObject({ banned: true, banReason: PLATFORM_DISABLED_REASON });
    expect(writes).toEqual([]);
  });

  it('refuses a caller who lacks permissions the service user’s role holds', async () => {
    const { service, store, writes } = await harness({ slug: 'admin' });
    Object.assign(requireUser(store, 'su-a-owner'), { banned: true, banReason: ORG_DISABLED_REASON });

    await expect(service.enableServiceUser('su-a-owner')).rejects.toBeInstanceOf(ForbiddenException);

    expect(requireUser(store, 'su-a-owner').banned).toBe(true);
    expect(writes).toEqual([]);
  });

  it('lets an Owner enable a service user that holds Owner', async () => {
    const { service, store } = await harness({ slug: 'owner' });
    Object.assign(requireUser(store, 'su-a-owner'), { banned: true, banReason: ORG_DISABLED_REASON });

    await expect(service.enableServiceUser('su-a-owner')).resolves.toMatchObject({ disabled: false });
  });

  it.each([
    ['another organization’s service user', 'su-b'],
    ['a human member', 'human-a'],
    ['an unknown id', 'nobody'],
  ])('answers 404 for %s', async (_label, id) => {
    const { service } = await harness({ slug: 'owner' });

    await expect(service.enableServiceUser(id)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses API-key auth with 403', async () => {
    const { service, store } = await harness({ slug: 'owner', authType: AuthType.ApiKey });
    Object.assign(requireUser(store, 'su-a-disabled'), { banReason: ORG_DISABLED_REASON });

    await expect(service.enableServiceUser('su-a-disabled')).rejects.toBeInstanceOf(ForbiddenException);
    expect(requireUser(store, 'su-a-disabled').banned).toBe(true);
  });

  it.each(NON_MANAGERS)('refuses a %s with 403', async (slug) => {
    const { service } = await harness({ slug });

    await expect(service.enableServiceUser('su-a-disabled')).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('OrganizationServiceUsersService.removeServiceUser', () => {
  it('ends the membership, bans the user, deletes only its keys and records the event', async () => {
    const { service, store, writes, context } = await harness({ slug: 'admin' });

    await service.removeServiceUser('su-a');

    expect(store.members.find((member) => member.userId === 'su-a')?.deletedAt).toBeInstanceOf(Date);
    expect(requireUser(store, 'su-a')).toMatchObject({
      banned: true,
      banReason: 'Service user removed',
      banExpires: null,
    });
    expect([...store.apiKeys.keys()].sort()).toEqual(['key-human-a', 'key-su-a-owner', 'key-su-b']);
    expect(writes).toEqual([
      expect.objectContaining({
        actionKey: SERVICE_USER_EVENTS.removed.actionKey,
        durability: 'ATOMIC',
        targetId: 'su-a',
        metadata: { revokedKeyIds: ['key-su-a', 'key-su-a-off'] },
      }),
    ]);
    expect(context.intents).toEqual([
      expect.objectContaining({ resource: 'service-user', action: 'manage', denied: false, finalized: true }),
    ]);
  });

  it('drops the service user from the list and from every later action', async () => {
    const { service } = await harness({ slug: 'owner' });

    await service.removeServiceUser('su-a');

    const { data, meta } = await service.listServiceUsers({ page: 1 });
    expect(data.map((entry) => entry.id).sort()).toEqual(['su-a-disabled', 'su-a-owner']);
    expect(meta.totalItems).toBe(2);
    await expect(service.removeServiceUser('su-a')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.disableServiceUser('su-a')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.enableServiceUser('su-a')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.mintServiceUserApiKey('su-a', mint)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('removes a disabled service user without replacing the ban it already carries', async () => {
    const { service, store } = await harness({ slug: 'owner' });
    Object.assign(requireUser(store, 'su-a-disabled'), { banReason: PLATFORM_DISABLED_REASON });

    await service.removeServiceUser('su-a-disabled');

    expect(requireUser(store, 'su-a-disabled')).toMatchObject({ banned: true, banReason: PLATFORM_DISABLED_REASON });
    expect(store.members.find((member) => member.userId === 'su-a-disabled')?.deletedAt).toBeInstanceOf(Date);
  });

  it('replaces the organization disable reason with the removal reason', async () => {
    const { service, store } = await harness({ slug: 'owner' });
    Object.assign(requireUser(store, 'su-a-disabled'), { banReason: ORG_DISABLED_REASON });

    await service.removeServiceUser('su-a-disabled');

    expect(requireUser(store, 'su-a-disabled')).toMatchObject({ banned: true, banReason: 'Service user removed' });
  });

  it.each([OPERATOR_AUTOMATION_USER_EMAIL, EGRESS_READER_USER_EMAIL])(
    'answers 409 for the platform-managed service user %s and changes nothing',
    async (email) => {
      const { service, store, writes } = await harness({ slug: 'owner' });
      Object.assign(requireUser(store, 'su-a'), { email });

      await expect(service.removeServiceUser('su-a')).rejects.toBeInstanceOf(ConflictException);

      expect(store.members.find((member) => member.userId === 'su-a')?.deletedAt).toBeNull();
      expect(requireUser(store, 'su-a').banned).toBe(false);
      expect(store.apiKeys.has('key-su-a')).toBe(true);
      expect(writes).toEqual([]);
    },
  );

  it.each([
    ['another organization’s service user', 'su-b'],
    ['a human member', 'human-a'],
    ['an unknown id', 'nobody'],
  ])('answers 404 for %s and removes nothing', async (_label, id) => {
    const { service, store } = await harness({ slug: 'owner' });
    const keys = store.apiKeys.size;

    await expect(service.removeServiceUser(id)).rejects.toBeInstanceOf(NotFoundException);

    expect(store.apiKeys.size).toBe(keys);
    expect(store.members.every((member) => member.deletedAt === null)).toBe(true);
  });

  it('refuses API-key auth with 403', async () => {
    const { service, store } = await harness({ slug: 'owner', authType: AuthType.ApiKey });

    await expect(service.removeServiceUser('su-a')).rejects.toBeInstanceOf(ForbiddenException);
    expect(store.members.find((member) => member.userId === 'su-a')?.deletedAt).toBeNull();
  });

  it.each(NON_MANAGERS)('refuses a %s with 403', async (slug) => {
    const { service } = await harness({ slug });

    await expect(service.removeServiceUser('su-a')).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('OrganizationServiceUsersService.mintServiceUserApiKey', () => {
  it('mints a key owned by the service user, pinned to the organization, with the plaintext only in the response', async () => {
    const { service, store, writes, logger, authClient, context } = await harness({ slug: 'owner' });

    const minted = await service.mintServiceUserApiKey('su-a', mint);

    expect(minted).toMatchObject({ id: 'key-minted', key: PLAINTEXT, name: 'ci', permissions: ['device:read'] });
    expect(authClient.api.createApiKey).toHaveBeenCalledWith({
      body: expect.objectContaining({
        userId: 'su-a',
        expiresIn: 30 * 24 * 60 * 60,
        permissions: { device: ['read'] },
        metadata: { organizationId: ORG_A },
      }),
    });
    expect(store.apiKeys.get('key-minted')?.organizationId).toBe(ORG_A);
    expect(writes).toEqual([
      expect.objectContaining({
        tier: 'EVIDENCE',
        durability: 'POST_COMMIT',
        actionKey: SERVICE_USER_EVENTS.keyMinted.actionKey,
        targetId: 'key-minted',
        metadata: {
          serviceUserId: 'su-a',
          scope: 'explicit',
          grantedKeys: ['device:read'],
          operatorScopeGranted: false,
        },
      }),
    ]);
    expect(JSON.stringify(writes)).not.toContain(PLAINTEXT);
    expect(loggedText(logger)).not.toContain(PLAINTEXT);
    expect(context.intents).toEqual([expect.objectContaining({ resource: 'service-user', finalized: true })]);
  });

  it('answers 400 for an empty scope', async () => {
    const { service, authClient } = await harness({ slug: 'owner' });

    const attempt = service.mintServiceUserApiKey('su-a', { ...mint, permissions: [] });

    await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
    await expect(attempt).rejects.toThrow(SERVICE_USER_EMPTY_PERMISSIONS_MESSAGE);
    expect(authClient.api.createApiKey).not.toHaveBeenCalled();
  });

  it('answers 403 for a permission the actor does not hold', async () => {
    const { service, authClient } = await harness({ slug: 'admin' });

    await expect(
      service.mintServiceUserApiKey('su-a-owner', { ...mint, permissions: ['organization:delete'] }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(authClient.api.createApiKey).not.toHaveBeenCalled();
  });

  it('answers 403 for a permission the service user’s role does not hold', async () => {
    const { service, authClient } = await harness({ slug: 'owner' });

    await expect(
      service.mintServiceUserApiKey('su-a', { ...mint, permissions: ['device:update'] }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(authClient.api.createApiKey).not.toHaveBeenCalled();
  });

  it.each(['service-user:manage', 'api-key:create', 'api-key:update', 'api-key:delete', 'organization:manage-owners'])(
    'never grants the non-delegable %s, even to an owner-role service user minted by an Owner',
    async (permission) => {
      const { service, authClient } = await harness({ slug: 'owner' });

      await expect(
        service.mintServiceUserApiKey('su-a-owner', { ...mint, permissions: ['device:read', permission] }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(authClient.api.createApiKey).not.toHaveBeenCalled();
    },
  );

  it('answers 400 for a disabled service user', async () => {
    const { service, authClient } = await harness({ slug: 'owner' });

    await expect(service.mintServiceUserApiKey('su-a-disabled', mint)).rejects.toBeInstanceOf(BadRequestException);
    expect(authClient.api.createApiKey).not.toHaveBeenCalled();
  });

  it.each([
    ['another organization’s service user', 'su-b'],
    ['a human member', 'human-a'],
  ])('answers 404 for %s', async (_label, id) => {
    const { service, authClient } = await harness({ slug: 'owner' });

    await expect(service.mintServiceUserApiKey(id, mint)).rejects.toBeInstanceOf(NotFoundException);
    expect(authClient.api.createApiKey).not.toHaveBeenCalled();
  });

  it('refuses API-key auth with 403', async () => {
    const { service, authClient } = await harness({ slug: 'owner', authType: AuthType.ApiKey });

    await expect(service.mintServiceUserApiKey('su-a', mint)).rejects.toBeInstanceOf(ForbiddenException);
    expect(authClient.api.createApiKey).not.toHaveBeenCalled();
  });

  it.each(NON_MANAGERS)('refuses a %s with 403', async (slug) => {
    const { service, authClient } = await harness({ slug });

    await expect(service.mintServiceUserApiKey('su-a', mint)).rejects.toBeInstanceOf(ForbiddenException);
    expect(authClient.api.createApiKey).not.toHaveBeenCalled();
  });

  it('deletes the orphaned key and records nothing when the organization pin fails', async () => {
    const { service, store, prisma, writes, logger } = await harness({ slug: 'owner' });
    prisma.apiKey.update.mockRejectedValueOnce(new Error('pin failed'));

    await expect(service.mintServiceUserApiKey('su-a', mint)).rejects.toThrow('pin failed');

    expect(store.apiKeys.has('key-minted')).toBe(false);
    expect(writes).toEqual([]);
    expect(loggedText(logger)).not.toContain(PLAINTEXT);
  });

  it('revokes a minted key that came back without an expiration and answers 500', async () => {
    const { service, store, authClient, writes, logger } = await harness({ slug: 'owner' });
    const original = authClient.api.createApiKey.getMockImplementation();
    if (!original) throw new Error('missing createApiKey implementation');
    authClient.api.createApiKey.mockImplementationOnce(async (args) => ({
      ...(await original(args)),
      expiresAt: null,
    }));

    await expect(service.mintServiceUserApiKey('su-a', mint)).rejects.toBeInstanceOf(InternalServerErrorException);

    expect(store.apiKeys.has('key-minted')).toBe(false);
    expect(writes.map((write) => write.actionKey)).toEqual(['service-user.key-minted', 'service-user.key-revoked']);
    expect(loggedText(logger)).not.toContain(PLAINTEXT);
  });
});

describe('OrganizationServiceUsersService.revokeServiceUserApiKey', () => {
  it('deletes the service user’s key and records the event atomically', async () => {
    const { service, store, writes } = await harness({ slug: 'admin' });

    await service.revokeServiceUserApiKey('su-a', 'key-su-a');

    expect(store.apiKeys.has('key-su-a')).toBe(false);
    expect(writes).toEqual([
      expect.objectContaining({
        actionKey: SERVICE_USER_EVENTS.keyRevoked.actionKey,
        durability: 'ATOMIC',
        targetId: 'key-su-a',
        metadata: { serviceUserId: 'su-a' },
      }),
    ]);
  });

  it('still revokes a disabled service user’s key', async () => {
    const { service, store } = await harness({ slug: 'owner' });
    store.apiKeys.set('key-off', { ...requireKey(store, 'key-su-a'), id: 'key-off', userId: 'su-a-disabled' });

    await service.revokeServiceUserApiKey('su-a-disabled', 'key-off');

    expect(store.apiKeys.has('key-off')).toBe(false);
  });

  it.each([
    ['a human’s key', 'su-a', 'key-human-a'],
    ['another service user’s key', 'su-a', 'key-su-a-owner'],
    ['another organization’s service user', 'su-b', 'key-su-b'],
    ['a human member', 'human-a', 'key-human-a'],
  ])('answers 404 for %s', async (_label, serviceUserId, apiKeyId) => {
    const { service, store } = await harness({ slug: 'owner' });

    await expect(service.revokeServiceUserApiKey(serviceUserId, apiKeyId)).rejects.toBeInstanceOf(NotFoundException);
    expect(store.apiKeys.has(apiKeyId)).toBe(true);
  });

  it('refuses API-key auth with 403', async () => {
    const { service, store } = await harness({ slug: 'owner', authType: AuthType.ApiKey });

    await expect(service.revokeServiceUserApiKey('su-a', 'key-su-a')).rejects.toBeInstanceOf(ForbiddenException);
    expect(store.apiKeys.has('key-su-a')).toBe(true);
  });

  it.each(NON_MANAGERS)('refuses a %s with 403', async (slug) => {
    const { service } = await harness({ slug });

    await expect(service.revokeServiceUserApiKey('su-a', 'key-su-a')).rejects.toBeInstanceOf(ForbiddenException);
  });
});

function requireKey(store: Store, id: string): FakeApiKey {
  const found = store.apiKeys.get(id);
  if (!found) throw new Error(`missing key ${id}`);
  return found;
}
