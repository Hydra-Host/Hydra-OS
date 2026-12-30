// Proves the operator automation key seed is idempotent, never rejects, never logs the key, and stores a scope the API-key guard enforces.
// Setup: a mocked Nest container with a Prisma double; the stored scope is read back through buildApiKeyIdentityContext.
import { Logger } from '@nestjs/common';
import { EGRESS_READER_USER_EMAIL, OPERATOR_AUTOMATION_USER_EMAIL } from '@repo/auth';
import {
  isOwnerCapable,
  type PermissionAudienceOptions,
  type PermissionDefinition,
  RbacService,
} from '@repo/auth/rbac';
import { OrganizationMembershipRole, Prisma } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildApiKeyIdentityContext } from '../../../auth/api-key-identity';
import { PrismaClient } from '../../../prisma/prisma.client';
import { hashApiKey } from '../api-key-hash';
import {
  EGRESS_READER_KEY,
  OPERATOR_AUTOMATION_KEY_NAME,
  OPERATOR_AUTOMATION_KEY_SEED_LIMIT_MS,
  operatorAutomationKeyId,
  operatorAutomationRoleId,
  seededKeyId,
  seededRoleId,
  seedEgressReaderKey,
  seedOperatorAutomationKey,
} from '../seed-operator-automation-key';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const USER_ID = 'user-automation';
const API_KEY = `brk_${'a1B2c3D4'.repeat(6)}`;
const KEY_ID = operatorAutomationKeyId(ORG_ID);
const ROLE_ID = operatorAutomationRoleId(ORG_ID);
const SSO_SCOPE = JSON.stringify({ organization: ['configure-sso'] });
const IDENTITY_PROVIDER_PERMISSIONS = 'organization:configure-sso,organization:manage-identity-provider';

const seedRoleEnv = {
  HYDRAOS_OPERATOR_ORG_ID: ORG_ID,
  HYDRAOS_BOOTSTRAP_API_KEY: API_KEY,
  HYDRAOS_BOOTSTRAP_API_KEY_PERMISSIONS: 'organization:configure-sso',
};
const automationEnv = { ...seedRoleEnv, HYDRAOS_BOOTSTRAP_API_KEY_ROLE: 'admin' };

const permission = (key: string, scope?: 'operator'): PermissionDefinition => {
  const [resource, action] = key.split(':');
  return { resource, action, description: '', audit: 'mutating', ...(scope ? { scope } : {}) };
};
const CATALOG = [
  'organization:configure-sso',
  'organization:manage-identity-provider',
  'organization:manage-owners',
  'device:read',
  'device:update',
  'api-key:create',
].map((key) => permission(key));
const OPERATOR_CATALOG = [
  ...CATALOG,
  permission('probe:operate', 'operator'),
  permission('zctrl-egress:read', 'operator'),
];
const permissionRowId = (key: string) => `permission-${key}`;

function role(
  slug: string,
  permissions: string[],
  options: { isOwnerCapable?: boolean; organizationId?: string } = {},
) {
  return {
    id: `role-${slug}`,
    slug,
    isSystem: options.organizationId === undefined,
    organizationId: options.organizationId ?? null,
    isOwnerCapable: options.isOwnerCapable ?? false,
    rolePermissions: permissions.map((key) => {
      const [resource, action] = key.split(':');
      return { permission: { resource, action } };
    }),
  };
}

const ADMIN_PERMISSIONS = ['organization:configure-sso', 'device:read', 'device:update', 'api-key:create'];
const ROLES = [
  role('owner', [...ADMIN_PERMISSIONS, 'organization:manage-identity-provider', 'organization:manage-owners'], {
    isOwnerCapable: true,
  }),
  role('admin', ADMIN_PERMISSIONS),
  role('member', ['device:read']),
  role('probe-operator', ['probe:operate'], { organizationId: ORG_ID }),
];

const uniqueViolation = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });

interface StoredSeedRole {
  name: string;
  slug: string;
  description: string | null;
  archivedAt: Date | null;
  organizationId: string | null;
  isSystem: boolean;
  rolePermissions: { permissionId: string }[];
}

interface AppOptions {
  catalog?: PermissionDefinition[];
  seedRole?: StoredSeedRole | null;
  slugHolder?: { id: string } | null;
  roleMembers?: { email: string; deletedAt: Date | null }[];
  roleInvitations?: { status: string; expiresAt: Date }[];
  roleMappings?: number;
  missingPermissionRows?: string[];
  reversePermissionRows?: boolean;
  roleCreateError?: Error;
  organization?: { deletedAt: Date | null } | null;
  user?: { id: string; kind: 'Service' | 'Human' } | null;
  member?: { id: string; assignedRoleId: string; deletedAt: Date | null } | null;
  apiKey?: {
    key: string;
    permissions: string | null;
    userId: string;
    organizationId: string;
    enabled: boolean;
    operatorScopeGranted: boolean | null;
  } | null;
  userCreateError?: Error;
  apiKeyCreateError?: Error;
  organizationLookup?: () => Promise<unknown>;
}

const seededUser = { id: USER_ID, kind: 'Service' as const };
const seededMember = { id: 'member-1', assignedRoleId: 'role-admin', deletedAt: null };
const seedRoleMember = { ...seededMember, assignedRoleId: ROLE_ID };
const SEED_ROLE_METADATA = {
  name: 'Hub automation',
  slug: 'hub-automation',
  description:
    'Managed by the hub for its automation API key. Each hub start restores this role and sets its permissions to the list in the hub environment.',
  archivedAt: null,
};
const storedSeedRole = (permissions: string[], changes: Partial<StoredSeedRole> = {}): StoredSeedRole => ({
  ...SEED_ROLE_METADATA,
  organizationId: ORG_ID,
  isSystem: false,
  rolePermissions: permissions.map((key) => ({ permissionId: permissionRowId(key) })),
  ...changes,
});
const seededKey = {
  key: hashApiKey(API_KEY),
  permissions: SSO_SCOPE,
  userId: USER_ID,
  organizationId: ORG_ID,
  enabled: true,
  operatorScopeGranted: false,
};

function makeApp(options: AppOptions = {}) {
  const organization = 'organization' in options ? options.organization : { deletedAt: null };
  const catalog = options.catalog ?? CATALOG;
  const seedRole = options.seedRole ?? null;
  const slugHolder =
    'slugHolder' in options ? options.slugHolder : seedRole?.slug === SEED_ROLE_METADATA.slug ? { id: ROLE_ID } : null;
  const transaction: { open: boolean; holderCounts: boolean[]; permissionReads: boolean[] } = {
    open: false,
    holderCounts: [],
    permissionReads: [],
  };
  const inTransaction = <T>(count: T): Promise<T> => {
    transaction.holderCounts.push(transaction.open);
    return Promise.resolve(count);
  };
  const prisma = {
    organization: {
      findUnique: options.organizationLookup
        ? vi.fn(options.organizationLookup)
        : vi.fn().mockResolvedValue(organization),
    },
    organizationMemberRole: {
      findUnique: vi.fn(({ where }: { where: { id?: string } }) => Promise.resolve(where.id ? seedRole : slugHolder)),
      create: options.roleCreateError
        ? vi.fn().mockRejectedValue(options.roleCreateError)
        : vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
    },
    permission: {
      findMany: vi.fn(({ where }: { where: { OR: { resource: string; action: string }[] } }) => {
        transaction.permissionReads.push(transaction.open);
        const rows = where.OR.map(({ resource, action }) => ({
          id: permissionRowId(`${resource}:${action}`),
          resource,
          action,
        })).filter((row) => !options.missingPermissionRows?.includes(`${row.resource}:${row.action}`));
        return Promise.resolve(options.reversePermissionRows ? rows.reverse() : rows);
      }),
    },
    rolePermission: {
      createMany: vi.fn().mockResolvedValue({}),
      deleteMany: vi.fn().mockResolvedValue({}),
    },
    invitation: {
      count: vi.fn(({ where }: { where: { status?: string; expiresAt?: { gt: Date } } }) =>
        inTransaction(
          (options.roleInvitations ?? []).filter(
            (invitation) =>
              (where.status === undefined || invitation.status === where.status) &&
              (where.expiresAt === undefined || invitation.expiresAt > where.expiresAt.gt),
          ).length,
        ),
      ),
    },
    ssoRoleMapping: { count: vi.fn((_args: unknown) => inTransaction(options.roleMappings ?? 0)) },
    user: {
      findUnique: vi.fn().mockResolvedValue(options.user ?? null),
      create: options.userCreateError
        ? vi.fn().mockRejectedValue(options.userCreateError)
        : vi.fn().mockResolvedValue({ id: USER_ID }),
    },
    member: {
      count: vi.fn(({ where }: { where: { deletedAt?: null; user?: { email: { not: string } } } }) =>
        inTransaction(
          (options.roleMembers ?? []).filter(
            (member) =>
              (where.deletedAt === undefined || member.deletedAt === null) && member.email !== where.user?.email.not,
          ).length,
        ),
      ),
      findUnique: vi.fn().mockResolvedValue(options.member ?? null),
      create: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
    },
    apiKey: {
      findUnique: vi.fn().mockResolvedValue(options.apiKey ?? null),
      create: options.apiKeyCreateError
        ? vi.fn().mockRejectedValue(options.apiKeyCreateError)
        : vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
    },
    $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => {
      transaction.open = true;
      try {
        return await run(prisma);
      } finally {
        transaction.open = false;
      }
    }),
  };
  const rootClient = {
    permission: { findMany: vi.fn().mockRejectedValue(new Error('permission rows read outside the transaction')) },
  };
  const permissionLookup = new RbacService(rootClient as never, { permissions: catalog, systemRoles: [] });
  const rbac = {
    listAllPermissions: vi.fn((audience?: PermissionAudienceOptions) =>
      audience?.operatorAudience === true && !options.catalog ? OPERATOR_CATALOG : catalog,
    ),
    listOrganizationRoles: vi.fn().mockResolvedValue(ROLES),
    withOwnerLock: vi.fn((_organizationId: string, run: (tx: unknown) => Promise<unknown>) => prisma.$transaction(run)),
    isOwnerCapable: vi.fn((permissions: Iterable<string>) => isOwnerCapable(catalog, permissions)),
    resolvePermissionRecords: vi.fn((keys: string[], tx?: Prisma.TransactionClient) =>
      permissionLookup.resolvePermissionRecords(keys, tx),
    ),
  };
  const get = vi.fn((token) => {
    if (token === PrismaClient) return prisma;
    if (token === RbacService) return rbac;
    throw new Error(`Unexpected token ${String(token)}`);
  });
  return { app: { get } as never, get, prisma, rbac, transaction };
}

function expectNoWrites(prisma: ReturnType<typeof makeApp>['prisma']) {
  expect(prisma.organizationMemberRole.create).not.toHaveBeenCalled();
  expect(prisma.organizationMemberRole.update).not.toHaveBeenCalled();
  expect(prisma.rolePermission.createMany).not.toHaveBeenCalled();
  expect(prisma.rolePermission.deleteMany).not.toHaveBeenCalled();
  expect(prisma.user.create).not.toHaveBeenCalled();
  expect(prisma.member.create).not.toHaveBeenCalled();
  expect(prisma.member.update).not.toHaveBeenCalled();
  expect(prisma.apiKey.create).not.toHaveBeenCalled();
  expect(prisma.apiKey.update).not.toHaveBeenCalled();
}

describe('seedOperatorAutomationKey', () => {
  let logLine: ReturnType<typeof vi.spyOn>;
  let logWarn: ReturnType<typeof vi.spyOn>;
  let logError: ReturnType<typeof vi.spyOn>;

  const loggedLines = () =>
    [...logLine.mock.calls, ...logWarn.mock.calls, ...logError.mock.calls].map(([line]) => String(line));

  beforeEach(() => {
    logLine = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    logWarn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([undefined, '', '   '])('does nothing when the key is %j', async (value) => {
    const { app, get } = makeApp();

    await seedOperatorAutomationKey(app, { ...automationEnv, HYDRAOS_BOOTSTRAP_API_KEY: value });

    expect(get).not.toHaveBeenCalled();
    expect(loggedLines()).toEqual([]);
  });

  it('creates the service user, its one membership, and the scoped key', async () => {
    const { app, prisma } = makeApp();

    await seedOperatorAutomationKey(app, automationEnv);

    expect(prisma.user.create).toHaveBeenCalledWith({
      data: {
        email: OPERATOR_AUTOMATION_USER_EMAIL,
        emailVerified: true,
        name: 'Operator automation',
        kind: 'Service',
      },
    });
    expect(prisma.member.create).toHaveBeenCalledWith({
      data: {
        userId: USER_ID,
        organizationId: ORG_ID,
        role: OrganizationMembershipRole.Admin,
        assignedRoleId: 'role-admin',
      },
    });
    expect(prisma.apiKey.create).toHaveBeenCalledWith({
      data: {
        id: KEY_ID,
        name: OPERATOR_AUTOMATION_KEY_NAME,
        start: 'brk_',
        prefix: 'brk_',
        key: hashApiKey(API_KEY),
        permissions: SSO_SCOPE,
        userId: USER_ID,
        organizationId: ORG_ID,
        enabled: true,
        operatorScopeGranted: false,
        rateLimitEnabled: true,
        rateLimitTimeWindow: 60_000,
        rateLimitMax: 100,
      },
    });
    expect(logLine).toHaveBeenCalledTimes(1);
    expect(logLine).toHaveBeenCalledWith(expect.stringContaining('created'));
    expect(logError).not.toHaveBeenCalled();
  });

  it('writes nothing when the user, the membership, and the key already match', async () => {
    const { app, prisma } = makeApp({ user: seededUser, member: seededMember, apiKey: seededKey });

    await seedOperatorAutomationKey(app, automationEnv);

    expectNoWrites(prisma);
    expect(prisma.apiKey.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: KEY_ID } }));
    expect(logLine).toHaveBeenCalledWith(expect.stringContaining('unchanged'));
  });

  it('stores the new hash when the key value changed', async () => {
    const { app, prisma } = makeApp({
      user: seededUser,
      member: seededMember,
      apiKey: { ...seededKey, key: hashApiKey(`brk_${'z'.repeat(48)}`) },
    });

    await seedOperatorAutomationKey(app, automationEnv);

    expect(prisma.apiKey.create).not.toHaveBeenCalled();
    expect(prisma.apiKey.update).toHaveBeenCalledWith({
      where: { id: KEY_ID },
      data: expect.objectContaining({ key: hashApiKey(API_KEY), permissions: SSO_SCOPE }),
    });
    expect(logLine).toHaveBeenCalledWith(expect.stringContaining('updated'));
  });

  it('stores the new scope when the permission list changed', async () => {
    const { app, prisma } = makeApp({ user: seededUser, member: seededMember, apiKey: seededKey });

    await seedOperatorAutomationKey(app, {
      ...automationEnv,
      HYDRAOS_BOOTSTRAP_API_KEY_PERMISSIONS: 'organization:configure-sso, device:read',
    });

    expect(prisma.apiKey.update).toHaveBeenCalledWith({
      where: { id: KEY_ID },
      data: expect.objectContaining({
        permissions: JSON.stringify({ device: ['read'], organization: ['configure-sso'] }),
      }),
    });
  });

  it.each([null, true])('stores no operator-scope grant on a key that has the grant %s', async (grant) => {
    const { app, prisma } = makeApp({
      user: seededUser,
      member: seededMember,
      apiKey: { ...seededKey, operatorScopeGranted: grant },
    });

    await seedOperatorAutomationKey(app, automationEnv);

    expect(prisma.apiKey.update).toHaveBeenCalledWith({
      where: { id: KEY_ID },
      data: expect.objectContaining({ operatorScopeGranted: false }),
    });
  });

  it('enables a key that was disabled while the environment still names it', async () => {
    const { app, prisma } = makeApp({
      user: seededUser,
      member: seededMember,
      apiKey: { ...seededKey, enabled: false },
    });

    await seedOperatorAutomationKey(app, automationEnv);

    expect(prisma.apiKey.update).toHaveBeenCalledWith({
      where: { id: KEY_ID },
      data: expect.objectContaining({ enabled: true }),
    });
  });

  it('sets the configured role on a service user that holds another role', async () => {
    const { app, prisma } = makeApp({
      user: seededUser,
      member: { ...seededMember, assignedRoleId: 'role-member' },
      apiKey: seededKey,
    });

    await seedOperatorAutomationKey(app, automationEnv);

    expect(prisma.member.update).toHaveBeenCalledWith({
      where: { id: 'member-1' },
      data: { role: OrganizationMembershipRole.Admin, assignedRoleId: 'role-admin', deletedAt: null },
    });
    expect(prisma.apiKey.update).not.toHaveBeenCalled();
    expect(logLine).toHaveBeenCalledWith(expect.stringContaining('updated'));
  });

  it('fails on a permission the hub does not know', async () => {
    const { app, prisma } = makeApp();

    await seedOperatorAutomationKey(app, {
      ...automationEnv,
      HYDRAOS_BOOTSTRAP_API_KEY_PERMISSIONS: 'organization:configure-sso,organization:fly',
    });

    expectNoWrites(prisma);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('unknown permissions: organization:fly'));
  });

  it('seeds a key with an operator-scope permission that the configured role holds', async () => {
    const { app, prisma } = makeApp();

    await seedOperatorAutomationKey(app, {
      ...automationEnv,
      HYDRAOS_BOOTSTRAP_API_KEY_PERMISSIONS: 'probe:operate',
      HYDRAOS_BOOTSTRAP_API_KEY_ROLE: 'probe-operator',
    });

    expect(logError).not.toHaveBeenCalled();
    expect(prisma.member.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ assignedRoleId: 'role-probe-operator' }),
    });
    expect(prisma.apiKey.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ permissions: JSON.stringify({ probe: ['operate'] }) }),
    });
    expect(logLine).toHaveBeenCalledWith(expect.stringContaining('created'));
  });

  it('fails on a permission that no API key can hold', async () => {
    const { app, prisma } = makeApp();

    await seedOperatorAutomationKey(app, { ...automationEnv, HYDRAOS_BOOTSTRAP_API_KEY_PERMISSIONS: 'api-key:create' });

    expectNoWrites(prisma);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('no API key can hold: api-key:create'));
  });

  it('fails when the permission list is missing', async () => {
    const { app, get } = makeApp();

    await seedOperatorAutomationKey(app, { ...automationEnv, HYDRAOS_BOOTSTRAP_API_KEY_PERMISSIONS: '' });

    expect(get).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('HYDRAOS_BOOTSTRAP_API_KEY_PERMISSIONS is required'));
  });

  it('fails when the role lacks a listed permission', async () => {
    const { app, prisma } = makeApp();

    await seedOperatorAutomationKey(app, { ...automationEnv, HYDRAOS_BOOTSTRAP_API_KEY_ROLE: 'member' });

    expectNoWrites(prisma);
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('Role "member" does not hold: organization:configure-sso'),
    );
  });

  it('refuses an owner-capable role', async () => {
    const { app, prisma } = makeApp();

    await seedOperatorAutomationKey(app, { ...automationEnv, HYDRAOS_BOOTSTRAP_API_KEY_ROLE: 'owner' });

    expectNoWrites(prisma);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('owner-capable'));
  });

  it('fails on a role slug the organization does not have', async () => {
    const { app, prisma } = makeApp();

    await seedOperatorAutomationKey(app, { ...automationEnv, HYDRAOS_BOOTSTRAP_API_KEY_ROLE: 'auditor' });

    expectNoWrites(prisma);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('"auditor" is not a role'));
  });

  it.each([
    ['too short', 'brk_short'],
    ['without the prefix', 'x'.repeat(48)],
    ['with a character outside the key alphabet', `brk_${'a'.repeat(40)} b`],
  ])('fails on a key %s', async (_label, value) => {
    const { app, get } = makeApp();

    await seedOperatorAutomationKey(app, { ...automationEnv, HYDRAOS_BOOTSTRAP_API_KEY: value });

    expect(get).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('HYDRAOS_BOOTSTRAP_API_KEY must'));
    expect(loggedLines().join('\n')).not.toContain(value);
  });

  it('fails when the operator organization does not exist', async () => {
    const { app, prisma } = makeApp({ organization: null });

    await expect(seedOperatorAutomationKey(app, automationEnv)).resolves.toBeUndefined();

    expectNoWrites(prisma);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining(`${ORG_ID} does not exist`));
  });

  it('refuses to take over a person who holds the reserved address', async () => {
    const { app, prisma } = makeApp({ user: { id: 'person-1', kind: 'Human' } });

    await seedOperatorAutomationKey(app, automationEnv);

    expectNoWrites(prisma);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('not a service user'));
  });

  it.each([
    ['user', { userCreateError: uniqueViolation() }],
    ['key', { user: seededUser, member: seededMember, apiKeyCreateError: uniqueViolation() }],
  ])('stays quiet when another replica created the %s first', async (_label, options) => {
    const { app } = makeApp(options);

    await expect(seedOperatorAutomationKey(app, automationEnv)).resolves.toBeUndefined();

    expect(logError).not.toHaveBeenCalled();
    expect(logLine).toHaveBeenCalledWith(expect.stringContaining('another replica'));
  });

  it('logs one line and resolves when a write fails', async () => {
    const { app } = makeApp({ userCreateError: new Error('database is down') });

    await expect(seedOperatorAutomationKey(app, automationEnv)).resolves.toBeUndefined();

    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('database is down'));
  });

  it('returns at the time limit with one error line when the database never answers', async () => {
    vi.useFakeTimers();
    const { app, prisma } = makeApp({ organizationLookup: () => new Promise<never>(() => {}) });
    const settled = vi.fn();

    const seeded = seedOperatorAutomationKey(app, automationEnv).then(settled);
    await vi.advanceTimersByTimeAsync(OPERATOR_AUTOMATION_KEY_SEED_LIMIT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(seeded).resolves.toBeUndefined();

    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('15 s'));
    expectNoWrites(prisma);
  });

  it('keeps a failure after the time limit out of the unhandled rejections', async () => {
    vi.useFakeTimers();
    let fail: (error: Error) => void = () => {};
    const late = new Promise<never>((_resolve, reject) => {
      fail = reject;
    });
    const { app } = makeApp({ organizationLookup: () => late });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);

    const seeded = seedOperatorAutomationKey(app, automationEnv);
    await vi.advanceTimersByTimeAsync(OPERATOR_AUTOMATION_KEY_SEED_LIMIT_MS);
    await seeded;
    fail(new Error(`too late for ${API_KEY}`));
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    await new Promise((resolve) => setImmediate(resolve));
    process.off('unhandledRejection', unhandled);

    expect(unhandled).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('after its time limit'));
    expect(loggedLines().join('\n')).not.toContain(API_KEY);
  });

  it('logs the result of a seed that finishes after the time limit', async () => {
    vi.useFakeTimers();
    let finish: (organization: { deletedAt: null }) => void = () => {};
    const slow = new Promise<{ deletedAt: null }>((resolve) => {
      finish = resolve;
    });
    const { app, prisma } = makeApp({ organizationLookup: () => slow });

    const seeded = seedOperatorAutomationKey(app, automationEnv);
    await vi.advanceTimersByTimeAsync(OPERATOR_AUTOMATION_KEY_SEED_LIMIT_MS);
    await seeded;
    expect(logLine).not.toHaveBeenCalled();
    finish({ deletedAt: null });
    await vi.advanceTimersByTimeAsync(0);

    expect(prisma.apiKey.create).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logLine).toHaveBeenCalledTimes(1);
    expect(logLine).toHaveBeenCalledWith(expect.stringContaining('created'));
    expect(logWarn).not.toHaveBeenCalled();
  });

  it('derives one stable version 5 id for the key of each organization', () => {
    expect(KEY_ID).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(operatorAutomationKeyId(ORG_ID)).toBe(KEY_ID);
    expect(operatorAutomationKeyId('22222222-2222-2222-2222-222222222222')).not.toBe(KEY_ID);
  });

  it('derives one stable version 5 id for the role of each organization, apart from the key id', () => {
    expect(ROLE_ID).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(operatorAutomationRoleId(ORG_ID)).toBe(ROLE_ID);
    expect(operatorAutomationRoleId('22222222-2222-2222-2222-222222222222')).not.toBe(ROLE_ID);
    expect(ROLE_ID).not.toBe(KEY_ID);
  });

  it('reads and writes no role of its own when the role variable names a role', async () => {
    const { app, prisma } = makeApp({ user: seededUser, member: seededMember, apiKey: seededKey });

    await seedOperatorAutomationKey(app, automationEnv);

    expectNoWrites(prisma);
    expect(prisma.organizationMemberRole.findUnique).not.toHaveBeenCalled();
    expect(prisma.member.count).not.toHaveBeenCalled();
    expect(logLine).toHaveBeenCalledWith(expect.stringContaining('role=admin (configured) roleId=role-admin'));
  });

  describe('with no role variable', () => {
    const identityProviderEnv = {
      ...seedRoleEnv,
      HYDRAOS_BOOTSTRAP_API_KEY_PERMISSIONS: IDENTITY_PROVIDER_PERMISSIONS,
    };

    it.each([undefined, '', '   '])('takes the role of the hub when the role variable is %j', async (value) => {
      const { app, prisma } = makeApp();

      await seedOperatorAutomationKey(app, { ...seedRoleEnv, HYDRAOS_BOOTSTRAP_API_KEY_ROLE: value });

      expect(prisma.member.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ assignedRoleId: ROLE_ID }),
      });
    });

    it('creates a role with exactly the listed permissions, an owner-only one included, for a new service user', async () => {
      const { app, prisma } = makeApp();

      await seedOperatorAutomationKey(app, identityProviderEnv);

      expect(prisma.organizationMemberRole.create).toHaveBeenCalledTimes(1);
      expect(prisma.organizationMemberRole.create).toHaveBeenCalledWith({
        data: {
          id: ROLE_ID,
          name: SEED_ROLE_METADATA.name,
          slug: 'hub-automation',
          description: SEED_ROLE_METADATA.description,
          isSystem: false,
          organizationId: ORG_ID,
          rolePermissions: {
            create: [
              { permissionId: permissionRowId('organization:configure-sso') },
              { permissionId: permissionRowId('organization:manage-identity-provider') },
            ],
          },
        },
      });
      expect(prisma.member.create).toHaveBeenCalledWith({
        data: {
          userId: USER_ID,
          organizationId: ORG_ID,
          role: OrganizationMembershipRole.Member,
          assignedRoleId: ROLE_ID,
        },
      });
      expect(prisma.apiKey.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          id: KEY_ID,
          permissions: JSON.stringify({ organization: ['configure-sso', 'manage-identity-provider'] }),
        }),
      });
      expect(logError).not.toHaveBeenCalled();
      expect(logLine).toHaveBeenCalledTimes(1);
      expect(logLine).toHaveBeenCalledWith(expect.stringContaining('Operator automation key created'));
      expect(logLine).toHaveBeenCalledWith(expect.stringContaining('role=hub-automation (created)'));
    });

    it('refuses an owner-only permission for the admin role', async () => {
      const { app, prisma } = makeApp();

      await seedOperatorAutomationKey(app, { ...identityProviderEnv, HYDRAOS_BOOTSTRAP_API_KEY_ROLE: 'admin' });

      expectNoWrites(prisma);
      expect(logError).toHaveBeenCalledWith(
        expect.stringContaining('Role "admin" does not hold: organization:manage-identity-provider'),
      );
    });

    it('writes the role, the service user, the membership, and the key in one transaction', async () => {
      const { app, prisma, rbac, transaction } = makeApp();
      const open: boolean[] = [];
      const record = () => {
        open.push(transaction.open);
        return Promise.resolve({ id: USER_ID });
      };
      prisma.organizationMemberRole.create.mockImplementation(record);
      prisma.user.create.mockImplementation(record);
      prisma.member.create.mockImplementation(record);
      prisma.apiKey.create.mockImplementation(record);

      await seedOperatorAutomationKey(app, seedRoleEnv);

      expect(rbac.withOwnerLock).toHaveBeenCalledTimes(1);
      expect(rbac.withOwnerLock).toHaveBeenCalledWith(ORG_ID, expect.any(Function));
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(open).toEqual([true, true, true, true]);
    });

    it('reads the permission rows once, through the client of the transaction', async () => {
      const { app, prisma, rbac, transaction } = makeApp();

      await seedOperatorAutomationKey(app, identityProviderEnv);

      expect(rbac.resolvePermissionRecords).toHaveBeenCalledTimes(1);
      expect(rbac.resolvePermissionRecords).toHaveBeenCalledWith(
        ['organization:configure-sso', 'organization:manage-identity-provider'],
        prisma,
      );
      expect(transaction.permissionReads).toEqual([true]);
      expect(logError).not.toHaveBeenCalled();
    });

    it('writes the permission ids in the order of the list when the database returns the rows in another order', async () => {
      const { app, prisma } = makeApp({ reversePermissionRows: true });

      await seedOperatorAutomationKey(app, identityProviderEnv);

      expect(prisma.organizationMemberRole.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          rolePermissions: {
            create: [
              { permissionId: permissionRowId('organization:configure-sso') },
              { permissionId: permissionRowId('organization:manage-identity-provider') },
            ],
          },
        }),
      });
    });

    it('writes nothing on a second start', async () => {
      const { app, prisma } = makeApp({
        seedRole: storedSeedRole(['organization:configure-sso']),
        user: seededUser,
        member: seedRoleMember,
        apiKey: seededKey,
      });

      await seedOperatorAutomationKey(app, seedRoleEnv);

      expectNoWrites(prisma);
      expect(logWarn).not.toHaveBeenCalled();
      expect(logLine).toHaveBeenCalledWith(expect.stringContaining('Operator automation key unchanged'));
      expect(logLine).toHaveBeenCalledWith(expect.stringContaining('role=hub-automation (unchanged)'));
    });

    it('counts the other holders of its role once at each start, in the transaction, with each filter', async () => {
      const { app, prisma, transaction } = makeApp({
        seedRole: storedSeedRole(['organization:configure-sso']),
        user: seededUser,
        member: seedRoleMember,
        apiKey: seededKey,
      });
      const before = Date.now();

      await seedOperatorAutomationKey(app, seedRoleEnv);

      expect(prisma.member.count).toHaveBeenCalledTimes(1);
      expect(prisma.member.count).toHaveBeenCalledWith({
        where: {
          assignedRoleId: ROLE_ID,
          deletedAt: null,
          user: { email: { not: OPERATOR_AUTOMATION_USER_EMAIL } },
        },
      });
      expect(prisma.invitation.count).toHaveBeenCalledTimes(1);
      expect(prisma.invitation.count).toHaveBeenCalledWith({
        where: { assignedRoleId: ROLE_ID, status: 'pending', expiresAt: { gt: expect.any(Date) } },
      });
      const notExpiredAfter = prisma.invitation.count.mock.calls[0][0].where.expiresAt?.gt.getTime();
      expect(notExpiredAfter).toBeGreaterThanOrEqual(before);
      expect(notExpiredAfter).toBeLessThanOrEqual(Date.now());
      expect(prisma.ssoRoleMapping.count).toHaveBeenCalledTimes(1);
      expect(prisma.ssoRoleMapping.count).toHaveBeenCalledWith({ where: { internalRoleId: ROLE_ID } });
      expect(transaction.holderCounts).toEqual([true, true, true]);
    });

    it('does not count holders for the role that it creates', async () => {
      const { app, prisma } = makeApp();

      await seedOperatorAutomationKey(app, seedRoleEnv);

      expect(prisma.organizationMemberRole.create).toHaveBeenCalledTimes(1);
      expect(prisma.member.count).not.toHaveBeenCalled();
      expect(prisma.invitation.count).not.toHaveBeenCalled();
      expect(prisma.ssoRoleMapping.count).not.toHaveBeenCalled();
      expect(logWarn).not.toHaveBeenCalled();
    });

    it.each([
      ['belongs to another organization', { organizationId: '22222222-2222-2222-2222-222222222222' }],
      ['is a system role', { isSystem: true }],
    ])('writes nothing when the row with its role id %s', async (_label, changes) => {
      const { app, prisma } = makeApp({
        seedRole: storedSeedRole(['organization:configure-sso'], changes),
        user: seededUser,
        member: seededMember,
        apiKey: { ...seededKey, enabled: false },
      });

      await seedOperatorAutomationKey(app, identityProviderEnv);

      expectNoWrites(prisma);
      expect(logLine).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledTimes(1);
      expect(logError).toHaveBeenCalledWith(
        expect.stringContaining('is not a custom role of the operator organization'),
      );
    });

    it('adds and removes permission rows when the list changed', async () => {
      const { app, prisma } = makeApp({
        seedRole: storedSeedRole(['organization:configure-sso', 'device:read']),
        user: seededUser,
        member: seedRoleMember,
        apiKey: seededKey,
      });

      await seedOperatorAutomationKey(app, identityProviderEnv);

      expect(prisma.rolePermission.deleteMany).toHaveBeenCalledWith({
        where: { roleId: ROLE_ID, permissionId: { in: [permissionRowId('device:read')] } },
      });
      expect(prisma.rolePermission.createMany).toHaveBeenCalledWith({
        data: [{ roleId: ROLE_ID, permissionId: permissionRowId('organization:manage-identity-provider') }],
        skipDuplicates: true,
      });
      expect(prisma.organizationMemberRole.create).not.toHaveBeenCalled();
      expect(prisma.organizationMemberRole.update).toHaveBeenCalledWith({
        where: { id: ROLE_ID },
        data: { updatedAt: expect.any(Date) },
      });
      expect(logLine).toHaveBeenCalledWith(expect.stringContaining('role=hub-automation (changed)'));
    });

    it('removes a permission that a person added to the role, and reports the change', async () => {
      const { app, prisma } = makeApp({
        seedRole: storedSeedRole(['organization:configure-sso', 'device:update']),
        user: seededUser,
        member: seedRoleMember,
        apiKey: seededKey,
      });

      await seedOperatorAutomationKey(app, seedRoleEnv);

      expect(prisma.rolePermission.deleteMany).toHaveBeenCalledTimes(1);
      expect(prisma.rolePermission.deleteMany).toHaveBeenCalledWith({
        where: { roleId: ROLE_ID, permissionId: { in: [permissionRowId('device:update')] } },
      });
      expect(prisma.rolePermission.createMany).not.toHaveBeenCalled();
      expect(prisma.apiKey.update).not.toHaveBeenCalled();
      expect(logLine).toHaveBeenCalledWith(expect.stringContaining('Operator automation key updated'));
    });

    describe('when others hold its role', () => {
      const serviceUserRow = { email: OPERATOR_AUTOMATION_USER_EMAIL, deletedAt: null };
      const person = { email: 'person@example.com', deletedAt: null };
      const inAnHour = () => new Date(Date.now() + 3_600_000);
      const stored = (permissions: string[], holders: AppOptions) =>
        makeApp({
          seedRole: storedSeedRole(permissions),
          user: seededUser,
          member: seedRoleMember,
          apiKey: seededKey,
          ...holders,
        });

      it.each<[string, AppOptions, string]>([
        [
          'a second member',
          { roleMembers: [serviceUserRow, person] },
          'members=1 pendingInvitations=0 ssoRoleMappings=0',
        ],
        [
          'a pending invitation',
          { roleMembers: [serviceUserRow], roleInvitations: [{ status: 'pending', expiresAt: inAnHour() }] },
          'members=0 pendingInvitations=1 ssoRoleMappings=0',
        ],
        [
          'an SSO role mapping',
          { roleMembers: [serviceUserRow], roleMappings: 1 },
          'members=0 pendingInvitations=0 ssoRoleMappings=1',
        ],
      ])('writes nothing when the list gains a permission and %s holds the role', async (_label, holders, counts) => {
        const { app, prisma } = stored(['organization:configure-sso'], holders);

        await seedOperatorAutomationKey(app, identityProviderEnv);

        expectNoWrites(prisma);
        expect(logLine).not.toHaveBeenCalled();
        expect(logError).toHaveBeenCalledTimes(1);
        expect(logError).toHaveBeenCalledWith(expect.stringContaining(counts));
        expect(logError).toHaveBeenCalledWith(expect.stringContaining('organization:manage-identity-provider'));
        expect(loggedLines().join('\n')).not.toContain('@');
      });

      it('names only the permission that the list adds when the database returns the rows in another order', async () => {
        const { app, prisma } = stored(['organization:manage-identity-provider'], {
          roleMembers: [serviceUserRow, person],
          reversePermissionRows: true,
        });

        await seedOperatorAutomationKey(app, identityProviderEnv);

        expectNoWrites(prisma);
        expect(logError).toHaveBeenCalledTimes(1);
        expect(logError).toHaveBeenCalledWith(
          expect.stringContaining('the hub does not add organization:configure-sso to it'),
        );
      });

      it('starts as before and warns once when a second member holds the role and the list is unchanged', async () => {
        const { app, prisma } = stored(['organization:configure-sso'], { roleMembers: [serviceUserRow, person] });

        await seedOperatorAutomationKey(app, seedRoleEnv);

        expectNoWrites(prisma);
        expect(logError).not.toHaveBeenCalled();
        expect(logLine).toHaveBeenCalledWith(expect.stringContaining('role=hub-automation (unchanged)'));
        expect(logWarn).toHaveBeenCalledTimes(1);
        expect(logWarn).toHaveBeenCalledWith(
          expect.stringContaining(
            'is for the automation service user alone, and others hold it (members=1 pendingInvitations=0 ssoRoleMappings=0)',
          ),
        );
        expect(loggedLines().join('\n')).not.toContain('@');
      });

      it('removes a permission when a second member holds the role and the list only loses one', async () => {
        const { app, prisma } = stored(['organization:configure-sso', 'device:read'], {
          roleMembers: [serviceUserRow, person],
        });

        await seedOperatorAutomationKey(app, seedRoleEnv);

        expect(prisma.rolePermission.deleteMany).toHaveBeenCalledWith({
          where: { roleId: ROLE_ID, permissionId: { in: [permissionRowId('device:read')] } },
        });
        expect(prisma.rolePermission.createMany).not.toHaveBeenCalled();
        expect(logError).not.toHaveBeenCalled();
        expect(logLine).toHaveBeenCalledWith(expect.stringContaining('role=hub-automation (changed)'));
        expect(logWarn).toHaveBeenCalledTimes(1);
        expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('members=1'));
      });

      it('adds a permission when the only other rows are a removed member and invitations that no one can accept', async () => {
        const { app, prisma } = stored(['organization:configure-sso'], {
          roleMembers: [serviceUserRow, { ...person, deletedAt: new Date('2026-01-01T00:00:00Z') }],
          roleInvitations: [
            { status: 'accepted', expiresAt: inAnHour() },
            { status: 'pending', expiresAt: new Date('2026-01-01T00:00:00Z') },
          ],
        });

        await seedOperatorAutomationKey(app, identityProviderEnv);

        expect(prisma.rolePermission.createMany).toHaveBeenCalledWith({
          data: [{ roleId: ROLE_ID, permissionId: permissionRowId('organization:manage-identity-provider') }],
          skipDuplicates: true,
        });
        expect(logError).not.toHaveBeenCalled();
        expect(logWarn).not.toHaveBeenCalled();
      });
    });

    it.each([
      ['with no role of its own', null],
      [
        'with its own role archived',
        storedSeedRole(['organization:configure-sso'], {
          archivedAt: new Date('2026-01-01T00:00:00Z'),
          slug: 'hub-automation-archived-5dc7a6a6',
        }),
      ],
    ])('writes nothing when another role holds the slug, %s', async (_label, seedRole) => {
      const { app, prisma } = makeApp({
        seedRole,
        slugHolder: { id: 'role-of-a-member' },
        user: seededUser,
        member: seededMember,
        apiKey: { ...seededKey, enabled: false },
      });

      await seedOperatorAutomationKey(app, identityProviderEnv);

      expectNoWrites(prisma);
      expect(logLine).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledTimes(1);
      expect(logError).toHaveBeenCalledWith(expect.stringContaining('slug "hub-automation"'));
      expect(logError).toHaveBeenCalledWith(expect.stringContaining('role-of-a-member'));
    });

    it.each([
      ['archived', { archivedAt: new Date('2026-01-01T00:00:00Z'), slug: 'hub-automation-archived-5dc7a6a6' }],
      ['renamed', { name: 'Break glass', description: null }],
    ])('restores its role that a person %s', async (_label, changes) => {
      const { app, prisma } = makeApp({
        seedRole: storedSeedRole(['organization:configure-sso'], changes),
        user: seededUser,
        member: seedRoleMember,
        apiKey: seededKey,
      });

      await seedOperatorAutomationKey(app, seedRoleEnv);

      expect(prisma.organizationMemberRole.update).toHaveBeenCalledWith({
        where: { id: ROLE_ID },
        data: SEED_ROLE_METADATA,
      });
      expect(prisma.organizationMemberRole.create).not.toHaveBeenCalled();
      expect(prisma.rolePermission.createMany).not.toHaveBeenCalled();
      expect(prisma.rolePermission.deleteMany).not.toHaveBeenCalled();
      expect(logLine).toHaveBeenCalledWith(expect.stringContaining('role=hub-automation (changed)'));
    });

    it('moves the service user from Admin to the role and keeps the key row', async () => {
      const { app, prisma } = makeApp({ user: seededUser, member: seededMember, apiKey: seededKey });

      await seedOperatorAutomationKey(app, seedRoleEnv);

      expect(prisma.organizationMemberRole.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ id: ROLE_ID }),
      });
      expect(prisma.member.update).toHaveBeenCalledWith({
        where: { id: 'member-1' },
        data: { role: OrganizationMembershipRole.Member, assignedRoleId: ROLE_ID, deletedAt: null },
      });
      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(prisma.apiKey.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: KEY_ID } }));
      expect(prisma.apiKey.create).not.toHaveBeenCalled();
      expect(prisma.apiKey.update).not.toHaveBeenCalled();
      expect(logLine).toHaveBeenCalledWith(expect.stringContaining('Operator automation key updated'));
    });

    it('refuses a listed set that is owner-capable', async () => {
      const { app, prisma } = makeApp({
        catalog: [permission('organization:configure-sso'), permission('device:read')],
      });

      await seedOperatorAutomationKey(app, {
        ...seedRoleEnv,
        HYDRAOS_BOOTSTRAP_API_KEY_PERMISSIONS: 'organization:configure-sso,device:read',
      });

      expectNoWrites(prisma);
      expect(logError).toHaveBeenCalledTimes(1);
      expect(logError).toHaveBeenCalledWith(expect.stringContaining('owner-capable'));
    });

    it.each([
      ['the hub does not know', 'organization:fly', 'unknown permissions: organization:fly'],
      ['no API key can hold', 'api-key:create', 'no API key can hold: api-key:create'],
    ])('fails on a permission that %s before it reads a role', async (_label, listed, message) => {
      const { app, prisma } = makeApp();

      await seedOperatorAutomationKey(app, { ...seedRoleEnv, HYDRAOS_BOOTSTRAP_API_KEY_PERMISSIONS: listed });

      expectNoWrites(prisma);
      expect(prisma.organizationMemberRole.findUnique).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledWith(expect.stringContaining(message));
    });

    it('writes nothing when the database has no row for a listed permission', async () => {
      const { app, prisma } = makeApp({ missingPermissionRows: ['organization:manage-identity-provider'] });

      await seedOperatorAutomationKey(app, identityProviderEnv);

      expectNoWrites(prisma);
      expect(logLine).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledTimes(1);
      expect(logError).toHaveBeenCalledWith(
        expect.stringContaining(
          'Permissions missing from database (seed out of sync): organization:manage-identity-provider',
        ),
      );
    });

    it('stays quiet when another replica created the role first', async () => {
      const { app, prisma } = makeApp({ roleCreateError: uniqueViolation() });

      await expect(seedOperatorAutomationKey(app, seedRoleEnv)).resolves.toBeUndefined();

      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(logError).not.toHaveBeenCalled();
      expect(logLine).toHaveBeenCalledWith(expect.stringContaining('another replica'));
    });

    it('never logs the key when the role write fails with a message that carries it', async () => {
      const { app } = makeApp({ roleCreateError: new Error(`driver echoed ${API_KEY}`) });

      await expect(seedOperatorAutomationKey(app, seedRoleEnv)).resolves.toBeUndefined();

      expect(logError).toHaveBeenCalledTimes(1);
      expect(loggedLines().join('\n')).toContain('[redacted]');
      expect(loggedLines().join('\n')).not.toContain(API_KEY);
    });
  });

  it('gives the legacy Member value to a service user with a system role that has no legacy counterpart', async () => {
    const { app, prisma, rbac } = makeApp();
    rbac.listOrganizationRoles.mockResolvedValue([...ROLES, role('operator', ['organization:configure-sso'])]);

    await seedOperatorAutomationKey(app, { ...automationEnv, HYDRAOS_BOOTSTRAP_API_KEY_ROLE: 'operator' });

    expect(prisma.member.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ role: OrganizationMembershipRole.Member, assignedRoleId: 'role-operator' }),
    });
  });

  it('never logs the key or its hash, on success or when an error message carries the key', async () => {
    const created = makeApp();
    await seedOperatorAutomationKey(created.app, automationEnv);
    const failed = makeApp({ userCreateError: new Error(`driver echoed ${API_KEY}`) });
    await seedOperatorAutomationKey(failed.app, automationEnv);

    const lines = loggedLines().join('\n');
    expect(lines).toContain('[redacted]');
    expect(lines).not.toContain(API_KEY);
    expect(lines).not.toContain(API_KEY.slice(0, 8));
    expect(lines).not.toContain(hashApiKey(API_KEY));
  });

  it('stores a scope that the API-key guard caps to the listed permissions', async () => {
    const { app, prisma } = makeApp();
    await seedOperatorAutomationKey(app, automationEnv);
    const stored = prisma.apiKey.create.mock.calls[0][0].data;

    const identity = await buildApiKeyIdentityContext(
      { id: stored.id, referenceId: stored.userId, name: stored.name },
      {
        prisma: {
          apiKey: {
            findUnique: vi
              .fn()
              .mockResolvedValue({
                organizationId: stored.organizationId,
                permissions: stored.permissions,
                enabled: true,
              }),
          },
        } as never,
        repo: {
          findOrganizationMember: vi.fn().mockResolvedValue({
            role: OrganizationMembershipRole.Admin,
            assignedRoleId: 'role-admin',
            organization: { id: ORG_ID, deletedAt: null },
            user: { id: USER_ID, banned: false, banExpires: null },
          }),
        },
        rbacResolver: { resolveEffectivePermissions: vi.fn().mockResolvedValue(new Set(ADMIN_PERMISSIONS)) },
        operatorAudience: { resolvesOperatorScope: vi.fn().mockReturnValue(true) },
        logger: { error: vi.fn(), warn: vi.fn() },
      },
      { onStaffHost: false },
    );

    expect(identity.organizationId).toBe(ORG_ID);
    expect(identity.permissions.has('organization:configure-sso')).toBe(true);
    expect(identity.permissions.has('device:update')).toBe(false);
    expect([...identity.permissions]).toEqual(['organization:configure-sso']);
  });
});

describe('seedEgressReaderKey', () => {
  const EGRESS_KEY_ID = seededKeyId(EGRESS_READER_KEY, ORG_ID);
  const EGRESS_ROLE_ID = seededRoleId(EGRESS_READER_KEY, ORG_ID);
  const egressEnv = { HYDRAOS_OPERATOR_ORG_ID: ORG_ID, HYDRAOS_EGRESS_READER_API_KEY: API_KEY };
  let logLine: ReturnType<typeof vi.spyOn>;
  let logError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logLine = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([undefined, '', '   '])('does nothing when the key is %j', async (value) => {
    const { app, get } = makeApp();

    await seedEgressReaderKey(app, { ...egressEnv, HYDRAOS_EGRESS_READER_API_KEY: value });

    expect(get).not.toHaveBeenCalled();
    expect(logLine).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });

  it('creates its own role, service user, membership, and key scoped to zctrl-egress:read alone', async () => {
    const { app, prisma } = makeApp();

    await seedEgressReaderKey(app, {
      ...egressEnv,
      HYDRAOS_BOOTSTRAP_API_KEY_PERMISSIONS: 'organization:configure-sso',
      HYDRAOS_BOOTSTRAP_API_KEY_ROLE: 'admin',
    });

    expect(prisma.organizationMemberRole.create).toHaveBeenCalledWith({
      data: {
        id: EGRESS_ROLE_ID,
        name: 'Hub egress reader',
        slug: 'hub-egress-reader',
        description: EGRESS_READER_KEY.roleDescription,
        isSystem: false,
        organizationId: ORG_ID,
        rolePermissions: { create: [{ permissionId: permissionRowId('zctrl-egress:read') }] },
      },
    });
    expect(prisma.user.create).toHaveBeenCalledWith({
      data: { email: EGRESS_READER_USER_EMAIL, emailVerified: true, name: 'Egress reader', kind: 'Service' },
    });
    expect(prisma.member.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ organizationId: ORG_ID, assignedRoleId: EGRESS_ROLE_ID }),
    });
    expect(prisma.apiKey.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id: EGRESS_KEY_ID,
        name: 'egress reader (environment)',
        key: hashApiKey(API_KEY),
        permissions: JSON.stringify({ 'zctrl-egress': ['read'] }),
        operatorScopeGranted: true,
      }),
    });
    expect(logError).not.toHaveBeenCalled();
    expect(logLine).toHaveBeenCalledWith(expect.stringContaining('Egress reader key created'));
  });

  const egressKey = {
    ...seededKey,
    permissions: JSON.stringify({ 'zctrl-egress': ['read'] }),
    operatorScopeGranted: true,
  };
  const egressMember = { ...seededMember, assignedRoleId: EGRESS_ROLE_ID };

  it.each([false, null])('stores the operator-scope grant on a key that has the grant %s', async (grant) => {
    const { app, prisma } = makeApp({
      user: seededUser,
      member: egressMember,
      apiKey: { ...egressKey, operatorScopeGranted: grant },
    });

    await seedEgressReaderKey(app, egressEnv);

    expect(prisma.apiKey.update).toHaveBeenCalledWith({
      where: { id: EGRESS_KEY_ID },
      data: expect.objectContaining({ operatorScopeGranted: true }),
    });
  });

  it('leaves a key that already has the operator-scope grant unchanged', async () => {
    const { app, prisma } = makeApp({ user: seededUser, member: egressMember, apiKey: egressKey });

    await seedEgressReaderKey(app, egressEnv);

    expect(prisma.apiKey.create).not.toHaveBeenCalled();
    expect(prisma.apiKey.update).not.toHaveBeenCalled();
  });

  it('writes nothing and logs one error line when the operator organization is not set', async () => {
    const { app, prisma } = makeApp();

    await expect(seedEgressReaderKey(app, { HYDRAOS_EGRESS_READER_API_KEY: API_KEY })).resolves.toBeUndefined();

    expectNoWrites(prisma);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('HYDRAOS_OPERATOR_ORG_ID'));
  });

  it('never logs the key when a write fails with a message that carries it', async () => {
    const { app } = makeApp({ userCreateError: new Error(`driver echoed ${API_KEY}`) });

    await seedEgressReaderKey(app, egressEnv);

    const lines = logError.mock.calls.map(([line]) => String(line)).join('\n');
    expect(lines).toContain('[redacted]');
    expect(lines).not.toContain(API_KEY);
  });

  it('derives ids of its own, apart from the ids of the automation key', () => {
    expect(EGRESS_KEY_ID).toBe('48ae8826-1f3b-5de6-ba1d-9cce094bfafc');
    expect(EGRESS_ROLE_ID).toBe('32137a72-97d8-5f76-857d-fff5a76429e3');
    expect(new Set([EGRESS_KEY_ID, EGRESS_ROLE_ID, KEY_ID, ROLE_ID]).size).toBe(4);
  });
});
