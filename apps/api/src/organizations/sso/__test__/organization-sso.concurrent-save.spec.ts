// Proves that a provider save lands only on the row that its checks read. Runs the real repository on an
// in-memory provider table and holds one write until another request has committed.
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthType } from '../../../auth/identity-context';
import type { ContextService } from '../../../common/context/context.service';
import { ssoProviderIdForOrganization } from '../organization-sso-provider.writer';
import { OrganizationSsoRepository } from '../organization-sso.repository';
import { OrganizationSsoService } from '../organization-sso.service';

type Row = Record<string, unknown>;

const ORG_ID = 'org-1';
const PROVIDER_ID = ssoProviderIdForOrganization(ORG_ID);
const OWNER_ISSUER = 'https://idp.example.com';
const CALLER_ISSUER = 'https://caller-idp.example.com';
const UNASSIGNABLE_ROLE = 'role-x';
const OWNER_ROLE = 'role-owner';
const BREAK_GLASS_USER = 'user-9';

beforeEach(() => {
  vi.stubEnv('BETTER_AUTH_SECRET', 'test-better-auth-secret-at-least-32-chars-long');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const providerRow = (overrides: Row = {}): Row => ({
  id: 'row-1',
  issuer: OWNER_ISSUER,
  domain: 'example.com',
  oidcConfig: JSON.stringify({ issuer: OWNER_ISSUER, clientId: 'client-1', clientSecret: 'secret-1' }),
  samlConfig: null,
  providerId: PROVIDER_ID,
  userId: 'u1',
  organizationId: ORG_ID,
  enabled: true,
  required: false,
  exactDomain: false,
  defaultRoleId: null,
  strict: false,
  breakGlassUserId: null,
  demoteOnMissingClaim: false,
  sessionsValidFrom: new Date('2026-01-01'),
  domainVerificationToken: 'tok-1',
  domainVerifiedAt: new Date('2026-01-01'),
  domainSupersededAt: null,
  rolesClaimName: null,
  lastRoleSyncVerifiedAt: null,
  lastRoleSyncClaimValue: null,
  lastRoleSyncResolvedRoleId: null,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-02'),
  ...overrides,
});

function providerTable(initial: Row | null) {
  const rows: Row[] = initial ? [{ ...initial }] : [];
  let inserted = rows.length;
  let gate: Promise<void> | null = null;
  let reachGate = () => {};

  const matching = (where: Row) => rows.filter((row) => Object.entries(where).every(([key, value]) => row[key] === value));
  const write = async () => {
    if (!gate) return;
    const held = gate;
    gate = null;
    reachGate();
    await held;
  };
  const insert = (data: Row) => {
    inserted += 1;
    const row = providerRow({ id: `row-${inserted}`, organizationId: null, domainVerificationToken: null, ...data });
    rows.push(row);
    return { ...row };
  };

  const ssoProvider = {
    findUnique: async ({ where }: { where: Row }) => {
      const [row] = matching(where);
      return row ? { ...row } : null;
    },
    create: async ({ data }: { data: Row }) => insert(data),
    update: async ({ where, data }: { where: Row; data: Row }) => {
      await write();
      const [row] = matching(where);
      if (!row) {
        throw new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
          code: 'P2025',
          clientVersion: 'test',
        });
      }
      return { ...Object.assign(row, data) };
    },
    updateManyAndReturn: async ({ where, data }: { where: Row; data: Row }) => {
      await write();
      return matching(where).map((row) => ({ ...Object.assign(row, data) }));
    },
    delete: async ({ where }: { where: Row }) => {
      const [row] = matching(where);
      if (row) rows.splice(rows.indexOf(row), 1);
      return row;
    },
    deleteMany: async ({ where }: { where: Row }) => {
      await write();
      const matched = matching(where);
      for (const row of matched) rows.splice(rows.indexOf(row), 1);
      return { count: matched.length };
    },
  };
  const prisma = {
    ssoProvider,
    member: {
      findFirst: async () => ({
        assignedRoleId: OWNER_ROLE,
        user: { banned: false, banExpires: null, _count: { accounts: 1 } },
      }),
    },
    account: { deleteMany: async () => ({ count: 0 }) },
    $transaction: (work: Promise<unknown>[] | ((tx: unknown) => Promise<unknown>)) =>
      Array.isArray(work) ? Promise.all(work) : work(prisma),
  };

  return {
    prisma,
    insert,
    stored: () => rows.map((row) => ({ ...row })),
    holdNextWrite() {
      let release = () => {};
      gate = new Promise<void>((resolve) => (release = resolve));
      const reached = new Promise<void>((resolve) => (reachGate = resolve));
      return { release, reached };
    },
  };
}

function build(opts: { existing: Row | null; assignable: boolean; ownerCapable?: boolean }) {
  const table = providerTable(opts.existing);
  const permissions = new Set(['organization:configure-sso']);
  const ctx = {
    organizationId: ORG_ID,
    identity: { authType: AuthType.Session, permissions },
    permissions,
    requirePermission: vi.fn(),
    userId: 'u1',
    requestId: 'req-1',
    actorFields: () => ({ actorType: 'UI', actorId: 'u1', actorLabel: 'a@example.com' }),
    requestFields: () => ({}),
    buildAuditPayload: vi.fn(() => ({ triggeredBy: 'u1', triggeredByEmail: 'a@example.com', organizationId: ORG_ID })),
  } as unknown as ContextService;
  const authClient = {
    api: {
      registerSSOProvider: vi.fn(({ body }: { body: { issuer: string; domain: string; oidcConfig: Row } }) =>
        Promise.resolve(
          table.insert({
            providerId: PROVIDER_ID,
            issuer: body.issuer,
            domain: body.domain,
            oidcConfig: JSON.stringify(body.oidcConfig),
            domainVerifiedAt: null,
          }),
        ),
      ),
    },
  };
  const discover = vi.fn((issuer: string) =>
    Promise.resolve({
      issuer,
      discoveryEndpoint: `${issuer}/.well-known/openid-configuration`,
      authorizationEndpoint: `${issuer}/authorize`,
      tokenEndpoint: `${issuer}/token`,
      jwksEndpoint: `${issuer}/jwks`,
      userInfoEndpoint: `${issuer}/userinfo`,
      tokenEndpointAuthentication: 'client_secret_basic' as const,
    }),
  );
  const rbac = {
    getRoleById: vi.fn((roleId: string) => Promise.resolve({ id: roleId, isOwnerCapable: roleId === OWNER_ROLE })),
    isOwnerCapable: vi.fn(() => opts.ownerCapable ?? false),
    userIsBanned: vi.fn(() => false),
    assertRoleAssignableBy: vi.fn(() => {
      if (!opts.assignable) throw new ForbiddenException('Cannot grant permissions you do not hold');
    }),
    canAssignRoleBy: vi.fn(() => opts.assignable),
  };
  const service = new OrganizationSsoService(
    new OrganizationSsoRepository(table.prisma as never),
    ctx,
    authClient as never,
    discover,
    { resolveTxt: vi.fn().mockResolvedValue([]) },
    { log: vi.fn(), error: vi.fn(), warn: vi.fn() } as never,
    { findAllForProvider: vi.fn().mockResolvedValue([]) } as never,
    rbac as never,
    null,
    { resolveEffectivePermissions: vi.fn().mockResolvedValue(new Set<string>()) },
    { consume: vi.fn(), recordFailure: vi.fn() } as never,
    { recordBestEffort: vi.fn() } as never,
    { refusalFor: vi.fn().mockResolvedValue(null), verifiedHolderElsewhere: vi.fn().mockResolvedValue(null) } as never,
    { consume: vi.fn() } as never,
  );
  return { service, table, rbac };
}

const save = (overrides: Row = {}) => ({
  issuer: OWNER_ISSUER,
  domain: 'example.com',
  clientId: 'client-1',
  ...overrides,
});

const outcomeOf = (request: Promise<unknown>) => request.catch((error: unknown) => error);

describe('upsertProvider concurrent saves', () => {
  it('refuses a save that keeps the default role when another save moved the issuer before its write', async () => {
    const { service, table } = build({
      existing: providerRow({ defaultRoleId: UNASSIGNABLE_ROLE }),
      assignable: false,
    });
    const held = table.holdNextWrite();
    const keepsRole = outcomeOf(service.upsertProvider({}, save({ defaultRoleId: UNASSIGNABLE_ROLE })));
    await held.reached;

    await service.upsertProvider({}, save({ issuer: CALLER_ISSUER, clientSecret: 'secret-1', defaultRoleId: null }));
    held.release();
    const outcome = await keepsRole;

    expect(table.stored()).toEqual([expect.objectContaining({ issuer: CALLER_ISSUER, defaultRoleId: null })]);
    expect(outcome).toBeInstanceOf(ConflictException);
  });

  it('refuses a save that keeps sign-in on when another save turned it off before its write', async () => {
    const { service, table } = build({ existing: providerRow({ enabled: true }), assignable: true });
    const held = table.holdNextWrite();
    const keepsSignInOn = outcomeOf(service.upsertProvider({}, save({ exactDomain: true })));
    await held.reached;

    await service.upsertProvider({}, save({ enabled: false }));
    held.release();
    const outcome = await keepsSignInOn;

    expect(table.stored()).toEqual([expect.objectContaining({ enabled: false, exactDomain: false })]);
    expect(outcome).toBeInstanceOf(ConflictException);
  });

  it('refuses a save that keeps required sso on when another save turned it off before its write', async () => {
    const { service, table } = build({ existing: providerRow({ required: true }), assignable: true });
    const held = table.holdNextWrite();
    const keepsRequiredOn = outcomeOf(service.upsertProvider({}, save({ exactDomain: true })));
    await held.reached;

    await service.upsertProvider({}, save({ required: false }));
    held.release();
    const outcome = await keepsRequiredOn;

    expect(table.stored()).toEqual([expect.objectContaining({ required: false, exactDomain: false })]);
    expect(outcome).toBeInstanceOf(ConflictException);
  });

  it('refuses a save that keeps the default role when the provider was deleted and created again before its write', async () => {
    const { service, table } = build({
      existing: providerRow({ defaultRoleId: UNASSIGNABLE_ROLE }),
      assignable: false,
    });
    const held = table.holdNextWrite();
    const keepsRole = outcomeOf(service.upsertProvider({}, save({ defaultRoleId: UNASSIGNABLE_ROLE })));
    await held.reached;

    await service.deleteProvider();
    await service.upsertProvider({}, save({ issuer: CALLER_ISSUER, clientSecret: 'caller-secret' }));
    held.release();
    const outcome = await keepsRole;

    expect(table.stored()).toEqual([
      expect.objectContaining({ id: 'row-2', issuer: CALLER_ISSUER, defaultRoleId: null }),
    ]);
    expect(outcome).toBeInstanceOf(ConflictException);
  });

  it('refuses the scoping write of a first configuration when its registered row was replaced', async () => {
    const { service, table } = build({ existing: null, assignable: true });
    const held = table.holdNextWrite();
    const first = outcomeOf(
      service.upsertProvider({}, save({ clientSecret: 'secret-1', defaultRoleId: 'role-a' })),
    );
    await held.reached;

    await service.deleteProvider();
    await service.upsertProvider({}, save({ issuer: CALLER_ISSUER, clientSecret: 'caller-secret' }));
    held.release();
    const outcome = await first;

    expect(table.stored()).toEqual([
      expect.objectContaining({ id: 'row-2', issuer: CALLER_ISSUER, defaultRoleId: null }),
    ]);
    expect(outcome).toBeInstanceOf(ConflictException);
  });

  describe('strict mode', () => {
    const requiredRow = (overrides: Row = {}) => providerRow({ required: true, ...overrides });

    it('refuses a save that removes the break-glass account when another save turned strict mode on before its write', async () => {
      const { service, table } = build({
        existing: requiredRow({ breakGlassUserId: BREAK_GLASS_USER }),
        assignable: true,
        ownerCapable: true,
      });
      const held = table.holdNextWrite();
      const removesAccount = outcomeOf(service.upsertProvider({}, save({ breakGlassUserId: null })));
      await held.reached;

      await service.upsertProvider({}, save({ strict: true }));
      held.release();
      const outcome = await removesAccount;

      expect(table.stored()).toEqual([expect.objectContaining({ strict: true, breakGlassUserId: BREAK_GLASS_USER })]);
      expect(outcome).toBeInstanceOf(ConflictException);
    });

    it('refuses a save that turns strict mode on when another save removed the break-glass account before its write', async () => {
      const { service, table } = build({
        existing: requiredRow({ breakGlassUserId: BREAK_GLASS_USER }),
        assignable: true,
        ownerCapable: true,
      });
      const held = table.holdNextWrite();
      const turnsStrictOn = outcomeOf(service.upsertProvider({}, save({ strict: true })));
      await held.reached;

      await service.upsertProvider({}, save({ breakGlassUserId: null }));
      held.release();
      const outcome = await turnsStrictOn;

      expect(table.stored()).toEqual([expect.objectContaining({ strict: false, breakGlassUserId: null })]);
      expect(outcome).toBeInstanceOf(ConflictException);
    });

    it('refuses a save of a caller who is not an owner when an owner turned strict mode on before its write', async () => {
      const { service, table, rbac } = build({
        existing: requiredRow({ breakGlassUserId: BREAK_GLASS_USER }),
        assignable: true,
        ownerCapable: false,
      });
      const held = table.holdNextWrite();
      const keepsStrictOff = outcomeOf(service.upsertProvider({}, save({ enabled: true })));
      await held.reached;

      rbac.isOwnerCapable.mockReturnValue(true);
      await service.upsertProvider({}, save({ strict: true }));
      held.release();
      const outcome = await keepsStrictOff;

      expect(table.stored()).toEqual([expect.objectContaining({ strict: true, breakGlassUserId: BREAK_GLASS_USER })]);
      expect(outcome).toBeInstanceOf(ConflictException);
    });

    it('refuses a removal by a caller who is not an owner when an owner turned strict mode on before its delete', async () => {
      const { service, table, rbac } = build({
        existing: requiredRow({ breakGlassUserId: BREAK_GLASS_USER }),
        assignable: true,
        ownerCapable: false,
      });
      const held = table.holdNextWrite();
      const removes = outcomeOf(service.deleteProvider());
      await held.reached;

      rbac.isOwnerCapable.mockReturnValue(true);
      await service.upsertProvider({}, save({ strict: true }));
      held.release();
      const outcome = await removes;

      expect(table.stored()).toEqual([expect.objectContaining({ strict: true, breakGlassUserId: BREAK_GLASS_USER })]);
      expect(outcome).toBeInstanceOf(ConflictException);
    });

    it('refuses a save that keeps demotion on when another save cleared the default role before its write', async () => {
      const { service, table } = build({
        existing: requiredRow({ rolesClaimName: 'roles', defaultRoleId: 'role-basic' }),
        assignable: true,
        ownerCapable: true,
      });
      const held = table.holdNextWrite();
      const turnsDemotionOn = outcomeOf(service.upsertProvider({}, save({ demoteOnMissingClaim: true })));
      await held.reached;

      await service.upsertProvider({}, save({ defaultRoleId: null }));
      held.release();
      const outcome = await turnsDemotionOn;

      expect(table.stored()).toEqual([
        expect.objectContaining({ demoteOnMissingClaim: false, defaultRoleId: null }),
      ]);
      expect(outcome).toBeInstanceOf(ConflictException);
    });
  });
});
