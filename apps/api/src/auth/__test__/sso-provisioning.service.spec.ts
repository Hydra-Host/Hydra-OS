import { mergePluginPermissions, type PluginPermissionSource } from '@hydrahost/plugin-sdk';
import { NotFoundException } from '@nestjs/common';
import { MAIN_APP_PERMISSIONS as CORE_APP_PERMISSIONS, RbacService, rolePermissionKeys } from '@repo/auth/rbac';
import { OrganizationMembershipRole, type Prisma } from '@repo/database';
import { createSsoProvisionUserAdapter } from '@repo/sso';
import { describe, expect, it, vi, type Mock } from 'vitest';
import type { RequestFields } from '../../common/context/context.service';
import { storedConfigForwardsClaim } from '../../organizations/sso/organization-sso-provider.writer';
import type { SsoProvisioningRule } from '../../organizations/sso/organization-sso.repository';
import { InviterGrantPolicy } from '../../organizations/invitations/inviter-grant-policy';
import { type SsoDemotionRule } from '../../organizations/sso/sso-role-mapping.repository';
import { buildSystemRoles } from '../../permissions/permissions.constants';
import { SsoProvisioningService, type SsoProvisionUserData } from '../sso-provisioning.service';

const DATA: SsoProvisionUserData = {
  userId: 'user-1',
  email: '  New.User@Example.COM ',
  providerId: 'sso-org-1',
  organizationId: 'org-1',
  domain: 'example.com',
  claims: {},
};

const NORMALIZED_EMAIL = 'new.user@example.com';
const FULL_CATALOG_COUNT = 9;
const REMOVED_AT = new Date('2026-01-01T00:00:00Z');

interface RoleFixture {
  isOwnerCapable?: boolean;
  permissionCount?: number;
}

function build(
  opts: {
    member?: { id: string; assignedRoleId?: string } | null;
    removedMember?: { id: string } | null;
    txMember?: { id: string; assignedRoleId?: string; deletedAt?: Date | null } | null;
    invitation?: { id: string; assignedRoleId: string; inviterId?: string } | null;
    inviterMembership?: {
      id: string;
      deletedAt: Date | null;
      assignedRoleId: string;
      user: { banned: boolean; banExpires: Date | null };
    } | null;
    inviterPermissions?: Set<string>;
    claimWins?: boolean;
    defaultRole?: { id: string } | null;
    user?: { firstName: string | null; lastName: string | null } | null;
    roleSyncConfig?: {
      claimName: string | null;
      mappings: { externalValue: string; internalRoleId: string }[];
      demotion?: SsoDemotionRule | null;
    } | null;
    roles?: Record<string, RoleFixture | 'not-found'>;
    txMemberEmail?: string;
    bannedUser?: boolean;
    provisioningRule?: SsoProvisioningRule | null;
  } = {},
) {
  const tx = {
    transaction: true,
    user: {
      findUnique: vi.fn().mockResolvedValue({ banned: opts.bannedUser ?? false, banExpires: null }),
    },
    member: {
      findUniqueOrThrow: vi
        .fn()
        .mockResolvedValue({ userId: 'user-1', user: { email: opts.txMemberEmail ?? 'existing-member@example.com' } }),
    },
  };
  const anyRow = opts.member
    ? { id: opts.member.id, deletedAt: null, assignedRoleId: opts.member.assignedRoleId ?? 'role-member' }
    : opts.removedMember
      ? { id: opts.removedMember.id, deletedAt: REMOVED_AT }
      : null;
  // Defaults the in-lock (tx) read to the same row the outer, pre-lock read saw — i.e. "no race" —
  // unless a test explicitly supplies `txMember` to simulate the membership changing under the lock.
  const txRow = !('txMember' in opts)
    ? anyRow
    : opts.txMember
      ? { deletedAt: null, ...opts.txMember }
      : (opts.txMember ?? null);
  const memberships = {
    findByUserIdAndOrganizationId: vi
      .fn()
      .mockImplementation((_userId: string, _organizationId: string, txArg?: Prisma.TransactionClient) =>
        Promise.resolve(txArg ? (opts.txMember ?? null) : (opts.member ?? null)),
      ),
    findByUserIdAndOrganizationIdIncludingRemoved: vi
      .fn()
      .mockImplementation((_userId: string, _organizationId: string, txArg?: Prisma.TransactionClient) =>
        Promise.resolve(txArg ? txRow : anyRow),
      ),
    requireSystemRoleId: vi.fn().mockImplementation(async () => {
      if (opts.defaultRole === null) throw new Error('Required active system role "member" is unavailable');
      return (opts.defaultRole ?? { id: 'role-member' }).id;
    }),
    create: vi.fn().mockResolvedValue({ id: 'member-1' }),
    updateAssignedRole: vi.fn().mockResolvedValue({ id: 'member-1' }),
  };
  const invitations = {
    findPendingByEmailAndOrganization: vi
      .fn()
      .mockResolvedValue(opts.invitation ? { inviterId: 'inviter-1', ...opts.invitation } : null),
    findInviterMembership: vi.fn().mockResolvedValue(opts.inviterMembership ?? null),
    claimPendingAsAccepted: vi.fn().mockResolvedValue(opts.claimWins ?? true),
  };
  const ownerLockOrgs: string[] = [];
  const rolesById = opts.roles ?? {};
  const rbac = {
    getRoleById: vi.fn().mockImplementation(async (roleId: string) => {
      const fixture = rolesById[roleId];
      if (fixture === 'not-found') throw new NotFoundException('Role not found');
      const isOwnerCapable = fixture?.isOwnerCapable ?? false;
      const permissionCount = fixture?.permissionCount ?? (isOwnerCapable ? FULL_CATALOG_COUNT : 0);
      return {
        id: roleId,
        isOwnerCapable,
        rolePermissions: Array.from({ length: permissionCount }, (_, index) => ({
          permission: { resource: 'resource', action: `action-${index}` },
        })),
      };
    }),
    userIsBanned: vi.fn((user: { banned: boolean | null }) => user.banned === true),
    canAssignRoleBy: vi.fn(
      (
        role: { rolePermissions: { permission: { resource: string; action: string } }[] },
        permissions: ReadonlySet<string>,
      ) => role.rolePermissions.every(({ permission }) => permissions.has(`${permission.resource}:${permission.action}`)),
    ),
    withOwnerLock: vi.fn().mockImplementation((organizationId: string, action: (t: typeof tx) => Promise<unknown>) => {
      ownerLockOrgs.push(organizationId);
      return action(tx);
    }),
  };
  const prisma = {
    user: {
      findUnique: vi
        .fn()
        .mockResolvedValue(opts.user === undefined ? { firstName: 'Ada', lastName: 'Lovelace' } : opts.user),
    },
  };
  const eventBus = { emit: vi.fn(), on: vi.fn(() => () => {}), off: vi.fn() };
  const logger = { debug: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const roleMappings = {
    findRoleSyncConfig: vi
      .fn()
      .mockResolvedValue({ demotion: null, ...(opts.roleSyncConfig ?? { claimName: null, mappings: [] }) }),
  };
  const ssoProviders = {
    recordRoleSyncDiagnostic: vi.fn().mockResolvedValue(undefined),
    findProvisioningRule: vi
      .fn()
      .mockResolvedValue(
        opts.provisioningRule === undefined
          ? { domain: 'example.com', exactDomain: false, defaultRoleId: null }
          : opts.provisioningRule,
      ),
  };
  const eventLog = {
    recordInTransaction: vi.fn().mockResolvedValue(undefined),
  };
  const rbacResolver = {
    resolveEffectivePermissions: vi.fn().mockResolvedValue(opts.inviterPermissions ?? new Set<string>()),
  };
  const contextService: { requestId: string | undefined; requestFields: Mock<() => RequestFields> } = {
    requestId: 'req-1',
    requestFields: vi.fn((): RequestFields => ({
      method: 'GET',
      path: '/api/v1/auth/sso/callback/sso-org-1',
      ipAddress: '203.0.113.7',
      userAgent: 'test-agent',
    })),
  };
  const service = new SsoProvisioningService(
    prisma as never,
    rbac as never,
    memberships as never,
    invitations as never,
    eventBus as never,
    logger as never,
    roleMappings as never,
    ssoProviders as never,
    eventLog as never,
    new InviterGrantPolicy(invitations as never, rbac as never, rbacResolver as never),
    contextService as never,
  );
  return {
    service,
    rbacResolver,
    prisma,
    tx,
    memberships,
    invitations,
    rbac,
    eventBus,
    logger,
    roleMappings,
    ssoProviders,
    eventLog,
    contextService,
    ownerLockOrgs,
  };
}

/** Lets a fire-and-forget `.catch()` chain run before assertions inspect its effects. */
const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

/** The rows of one action key that the service wrote inside the transaction. */
function rowsOf(eventLog: { recordInTransaction: ReturnType<typeof vi.fn> }, actionKey: string): unknown[][] {
  return eventLog.recordInTransaction.mock.calls.filter(([, row]) => row.actionKey === actionKey);
}

const expectedEvent = {
  organizationId: 'org-1',
  userId: 'user-1',
  email: NORMALIZED_EMAIL,
  firstName: 'Ada',
  lastName: 'Lovelace',
  role: OrganizationMembershipRole.Member,
};

describe('SsoProvisioningService.provision', () => {
  it('no-ops without writes or events when a live membership already exists', async () => {
    const { service, memberships, invitations, eventBus } = build({ member: { id: 'member-1' } });

    await service.provision(DATA);

    expect(memberships.findByUserIdAndOrganizationIdIncludingRemoved).toHaveBeenCalledWith('user-1', 'org-1');
    expect(invitations.findPendingByEmailAndOrganization).not.toHaveBeenCalled();
    expect(memberships.create).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('claims a pending invitation once and creates the membership with its assigned role', async () => {
    const { service, memberships, invitations, rbac, eventBus, tx, ownerLockOrgs } = build({
      invitation: { id: 'inv-1', assignedRoleId: 'role-custom' },
    });

    await service.provision(DATA);

    expect(invitations.findPendingByEmailAndOrganization).toHaveBeenCalledWith(NORMALIZED_EMAIL, 'org-1');
    expect(ownerLockOrgs).toEqual(['org-1']);
    expect(rbac.getRoleById).toHaveBeenCalledWith('role-custom', 'org-1', tx);
    expect(invitations.claimPendingAsAccepted).toHaveBeenCalledTimes(1);
    expect(invitations.claimPendingAsAccepted).toHaveBeenCalledWith('inv-1', tx);
    expect(memberships.create).toHaveBeenCalledTimes(1);
    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-custom',
      tx,
    );
    expect(memberships.requireSystemRoleId).not.toHaveBeenCalled();
    expect(eventBus.emit).toHaveBeenCalledTimes(1);
    expect(eventBus.emit).toHaveBeenCalledWith('member.added', expectedEvent);
  });

  it('rejects the accept without claiming when the assigned role fails validation', async () => {
    const { service, rbac, memberships, invitations, eventBus } = build({
      invitation: { id: 'inv-1', assignedRoleId: 'role-custom' },
    });
    rbac.getRoleById.mockRejectedValue(new NotFoundException('Role not found'));

    await expect(service.provision(DATA)).rejects.toThrow('Role not found');
    expect(invitations.claimPendingAsAccepted).not.toHaveBeenCalled();
    expect(memberships.create).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  describe('inviter re-check on a pending invitation', () => {
    const live = { id: 'm-inviter', deletedAt: null, assignedRoleId: 'role-inviter', user: { banned: false, banExpires: null } };
    const invitation = { id: 'inv-1', assignedRoleId: 'role-custom', inviterId: 'inviter-1' };
    const roles = { 'role-custom': { permissionCount: 2 } };
    const holdsEverything = new Set(['invitation:create', 'resource:action-0', 'resource:action-1']);

    async function expectRefused(opts: Parameters<typeof build>[0]) {
      const built = build({ invitation, roles, ...opts });
      const { service, memberships, invitations, eventBus, logger } = built;
      await expect(service.provision(DATA)).resolves.toBeUndefined();
      expect(invitations.claimPendingAsAccepted).not.toHaveBeenCalled();
      expect(memberships.create).not.toHaveBeenCalled();
      expect(memberships.requireSystemRoleId).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('left pending'));
      expect(rowsOf(built.eventLog, 'member.joined')).toHaveLength(0);
      expect(invitations.findInviterMembership).toHaveBeenCalledWith('inviter-1', 'org-1', built.tx);
      return built;
    }

    it.each([
      ['removed', { inviterMembership: { ...live, deletedAt: REMOVED_AT }, inviterPermissions: holdsEverything }],
      [
        'banned',
        { inviterMembership: { ...live, user: { banned: true, banExpires: null } }, inviterPermissions: holdsEverything },
      ],
    ])('refuses on the membership state alone when the inviter is %s', async (_name, opts) => {
      const { rbacResolver, rbac } = await expectRefused(opts);
      expect(rbacResolver.resolveEffectivePermissions).not.toHaveBeenCalled();
      expect(rbac.canAssignRoleBy).not.toHaveBeenCalled();
    });

    it('refuses when the inviter is demoted without the invitation permission', async () => {
      await expectRefused({
        inviterMembership: live,
        inviterPermissions: new Set(['resource:action-0', 'resource:action-1']),
      });
    });

    it('refuses when the inviter is demoted below the invited role', async () => {
      const { rbac } = await expectRefused({
        inviterMembership: live,
        inviterPermissions: new Set(['invitation:create', 'resource:action-0']),
      });
      expect(rbac.canAssignRoleBy).toHaveBeenCalledTimes(1);
    });

    it('claims the invitation when the inviter still dominates the invited role', async () => {
      const { service, memberships, invitations, rbacResolver, rbac, tx } = build({
        invitation,
        roles,
        inviterMembership: live,
        inviterPermissions: holdsEverything,
      });
      await service.provision(DATA);
      expect(invitations.findInviterMembership).toHaveBeenCalledWith('inviter-1', 'org-1', tx);
      expect(rbacResolver.resolveEffectivePermissions).toHaveBeenCalledWith(
        'role-inviter',
        { operatorAudience: true },
        tx,
      );
      expect(rbac.canAssignRoleBy).toHaveBeenCalledWith(expect.objectContaining({ id: 'role-custom' }), holdsEverything, true);
      expect(invitations.claimPendingAsAccepted).toHaveBeenCalledWith('inv-1', tx);
      expect(memberships.create).toHaveBeenCalledTimes(1);
    });

    it('claims the invitation when the inviter has no membership row', async () => {
      const { service, memberships, invitations, rbacResolver } = build({ invitation, inviterMembership: null });
      await service.provision(DATA);
      expect(rbacResolver.resolveEffectivePermissions).not.toHaveBeenCalled();
      expect(invitations.claimPendingAsAccepted).toHaveBeenCalledTimes(1);
      expect(memberships.create).toHaveBeenCalledTimes(1);
    });
  });

  it('no-ops when the invitation claim loses the race and a membership already landed', async () => {
    const { service, memberships, eventBus } = build({
      invitation: { id: 'inv-1', assignedRoleId: 'role-custom' },
      claimWins: false,
      txMember: { id: 'member-1' },
    });

    await service.provision(DATA);

    expect(memberships.create).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('logs and continues without blocking sign-in when the invitation claim loses the race and no membership exists', async () => {
    const { service, memberships, eventBus, logger } = build({
      invitation: { id: 'inv-1', assignedRoleId: 'role-custom' },
      claimWins: false,
      txMember: null,
    });

    await expect(service.provision(DATA)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('claimed concurrently'));
    expect(memberships.create).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('creates the domain-default membership under the owner lock when no invitation matches', async () => {
    const { service, memberships, eventBus, tx, ownerLockOrgs } = build({ invitation: null });

    await service.provision(DATA);

    expect(ownerLockOrgs).toEqual(['org-1']);
    expect(memberships.requireSystemRoleId).toHaveBeenCalledWith(OrganizationMembershipRole.Member);
    expect(memberships.create).toHaveBeenCalledTimes(1);
    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-member',
      tx,
    );
    expect(eventBus.emit).toHaveBeenCalledTimes(1);
    expect(eventBus.emit).toHaveBeenCalledWith('member.added', expectedEvent);
  });

  it('skips the domain-default write when a membership lands before the lock is acquired', async () => {
    const { service, memberships, eventBus } = build({ invitation: null, txMember: { id: 'member-1' } });

    await service.provision(DATA);

    expect(memberships.create).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('does not resurrect a membership an admin removed on the domain-default path', async () => {
    const { service, memberships, eventBus } = build({ invitation: null, removedMember: { id: 'member-1' } });

    await service.provision(DATA);

    expect(memberships.requireSystemRoleId).not.toHaveBeenCalled();
    expect(memberships.create).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('does not re-admit a removed member via a pending invitation and never reaches the invitation lookup', async () => {
    const { service, memberships, invitations, eventBus } = build({
      invitation: { id: 'inv-1', assignedRoleId: 'role-custom' },
      removedMember: { id: 'member-1' },
    });

    await service.provision(DATA);

    expect(invitations.findPendingByEmailAndOrganization).not.toHaveBeenCalled();
    expect(memberships.create).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('skips the domain-default path when the email domain does not match the provider domain', async () => {
    const { service, memberships, eventBus, ssoProviders } = build({
      invitation: null,
      provisioningRule: { domain: 'other.example', exactDomain: false, defaultRoleId: null },
    });

    await service.provision(DATA);

    expect(ssoProviders.findProvisioningRule).toHaveBeenCalledWith('sso-org-1');
    expect(memberships.requireSystemRoleId).not.toHaveBeenCalled();
    expect(memberships.create).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('reads the domain rule from the provider row, not from the sign-in payload', async () => {
    const { service, memberships } = build({ invitation: null });

    await service.provision({ ...DATA, domain: 'other.example' });

    expect(memberships.create).toHaveBeenCalledTimes(1);
  });

  it('skips the domain-default path for a subdomain email when the provider is exact', async () => {
    const exact = build({
      invitation: null,
      provisioningRule: { domain: 'example.com', exactDomain: true, defaultRoleId: null },
    });
    await exact.service.provision({ ...DATA, email: 'new.user@eu.example.com' });
    expect(exact.memberships.requireSystemRoleId).not.toHaveBeenCalled();
    expect(exact.memberships.create).not.toHaveBeenCalled();
    expect(exact.eventBus.emit).not.toHaveBeenCalled();

    const suffix = build({ invitation: null });
    await suffix.service.provision({ ...DATA, email: 'new.user@eu.example.com' });
    expect(suffix.memberships.create).toHaveBeenCalledTimes(1);
  });

  it('skips the domain-default path when the provider row is gone', async () => {
    const { service, memberships, eventBus } = build({ invitation: null, provisioningRule: null });

    await service.provision(DATA);

    expect(memberships.requireSystemRoleId).not.toHaveBeenCalled();
    expect(memberships.create).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('accepts a pending invitation even when the email domain does not match the provider domain', async () => {
    const { service, memberships, eventBus } = build({ invitation: { id: 'inv-1', assignedRoleId: 'role-custom' } });

    await service.provision({ ...DATA, domain: 'other.example' });

    expect(memberships.create).toHaveBeenCalledTimes(1);
    expect(eventBus.emit).toHaveBeenCalledTimes(1);
  });

  it('defaults missing user name fields to empty strings in the member.added payload', async () => {
    const { service, eventBus } = build({ user: null });

    await service.provision(DATA);

    expect(eventBus.emit).toHaveBeenCalledWith('member.added', {
      ...expectedEvent,
      firstName: '',
      lastName: '',
    });
  });

  it('throws when the system member role is missing', async () => {
    const { service, memberships, eventBus } = build({ defaultRole: null });

    await expect(service.provision(DATA)).rejects.toThrow('system role "member" is unavailable');
    expect(memberships.create).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('propagates prisma errors without emitting', async () => {
    const { service, memberships, eventBus } = build();
    memberships.create.mockRejectedValue(new Error('db down'));

    await expect(service.provision(DATA)).rejects.toThrow('db down');
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('is idempotent across repeated logins', async () => {
    const { service, memberships, eventBus } = build({ invitation: null });

    await service.provision(DATA);
    memberships.findByUserIdAndOrganizationIdIncludingRemoved.mockResolvedValue({ id: 'member-1', deletedAt: null });
    await service.provision(DATA);

    expect(memberships.create).toHaveBeenCalledTimes(1);
    expect(eventBus.emit).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['invitation path', { invitation: { id: 'inv-1', assignedRoleId: 'role-custom' } }],
    ['domain-default path', { invitation: null }],
    [
      'concurrent-claim path',
      { invitation: { id: 'inv-1', assignedRoleId: 'role-custom' }, claimWins: false, txMember: { id: 'member-1' } },
    ],
  ])('ends with a live membership on the %s', async (_name, opts) => {
    const { service, memberships } = build(opts);

    await service.provision(DATA);

    const membershipWritten = memberships.create.mock.calls.length === 1;
    const membershipPreexisting = 'txMember' in opts && opts.txMember !== null;
    expect(membershipWritten || membershipPreexisting).toBe(true);
  });

  it('reads prisma directly only for the member.added user lookup', async () => {
    for (const opts of [{ invitation: { id: 'inv-1', assignedRoleId: 'role-custom' } }, { invitation: null }]) {
      const { service, prisma } = build(opts);
      await service.provision(DATA);
      expect(prisma.user.findUnique).toHaveBeenCalledTimes(1);
    }
  });
});

describe('SsoProvisioningService.provision role-claim resolution', () => {
  it('resolves a new member via domain match to the role a claim value maps to', async () => {
    const { service, memberships, tx } = build({
      invitation: null,
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-admin': { permissionCount: 5 } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-admin',
      tx,
    );
  });

  it('picks the highest-privilege role (by permission count) when several claim values map to different roles', async () => {
    const { service, memberships, tx } = build({
      invitation: null,
      roleSyncConfig: {
        claimName: 'roles',
        mappings: [
          { externalValue: 'Billing.Manager', internalRoleId: 'role-billing' },
          { externalValue: 'Admin', internalRoleId: 'role-admin' },
        ],
      },
      roles: {
        'role-billing': { permissionCount: 2 },
        'role-admin': { permissionCount: 8 },
      },
    });

    await service.provision({ ...DATA, claims: { roles: ['Billing.Manager', 'Admin'] } });

    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-admin',
      tx,
    );
  });

  it('falls back to the system Member default when the claim is present but nothing matches a mapping', async () => {
    const { service, memberships, tx } = build({
      invitation: null,
      roleSyncConfig: { claimName: 'roles', mappings: [] },
    });

    await service.provision({ ...DATA, claims: { roles: ['Unmapped-Value'] } });

    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-member',
      tx,
    );
  });

  it('falls back to the system Member default when no roles claim is configured at all', async () => {
    const { service, memberships, tx } = build({ invitation: null });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-member',
      tx,
    );
  });

  it('creates a new member with a mapped owner-capable role', async () => {
    const { service, memberships, tx } = build({
      invitation: null,
      roleSyncConfig: {
        claimName: 'roles',
        mappings: [{ externalValue: 'Admin', internalRoleId: 'role-owner' }],
      },
      roles: { 'role-owner': { isOwnerCapable: true } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-owner',
      tx,
    );
  });

  it('keeps an invitation-assigned role even when the IdP claim would map to a different role', async () => {
    const { service, memberships, roleMappings, tx } = build({
      invitation: { id: 'inv-1', assignedRoleId: 'role-custom' },
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-admin': {} },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-custom',
      tx,
    );
    expect(roleMappings.findRoleSyncConfig).not.toHaveBeenCalled();
  });

  it('re-syncs an existing member to the newly mapped role on next login', async () => {
    const { service, memberships, roleMappings, tx, ownerLockOrgs } = build({
      member: { id: 'member-1', assignedRoleId: 'role-old' },
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-admin': { permissionCount: 2 } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(memberships.updateAssignedRole).toHaveBeenCalledWith('member-1', 'role-admin', tx);
    // A pending role change must still take the owner-management lock, exactly as before.
    expect(ownerLockOrgs).toEqual(['org-1']);
    // Only the in-lock read can match the two-arg form, pinning that it goes through the held
    // transaction instead of opening a second pooled connection.
    expect(roleMappings.findRoleSyncConfig).toHaveBeenCalledWith('sso-org-1', tx);
  });

  it('is a no-op for an existing member when the mapped role equals their current role', async () => {
    const { service, memberships } = build({
      member: { id: 'member-1', assignedRoleId: 'role-admin' },
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-admin': { permissionCount: 2 } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
  });

  const syncFor = (email: string, exactDomain: boolean) => {
    const built = build({
      member: { id: 'member-1', assignedRoleId: 'role-set-by-hand' },
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-admin': { permissionCount: 2 } },
      provisioningRule: { domain: 'example.com', exactDomain, defaultRoleId: null },
    });
    return { ...built, signIn: () => built.service.provision({ ...DATA, email, claims: { roles: ['Admin'] } }) };
  };

  it('keeps the role set by hand for a linked subdomain member when the provider is exact', async () => {
    const { signIn, memberships, eventLog, ownerLockOrgs } = syncFor('member@eu.example.com', true);

    await signIn();

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    expect(eventLog.recordInTransaction).not.toHaveBeenCalled();
    expect(ownerLockOrgs).toEqual([]);
  });

  it.each([
    ['a member on the exact domain when the provider is exact', 'member@example.com', true],
    ['a subdomain member when the provider matches subdomains', 'member@eu.example.com', false],
    [
      'a member whose email is off the provider domain when the provider matches subdomains',
      'member@elsewhere.test',
      false,
    ],
  ])('still re-syncs %s', async (_label, email, exactDomain) => {
    const { signIn, memberships, tx } = syncFor(email, exactDomain);

    await signIn();

    expect(memberships.updateAssignedRole).toHaveBeenCalledWith('member-1', 'role-admin', tx);
  });

  it('re-reads the member inside the lock and refuses to overwrite an owner grant that landed between the outer read and the lock', async () => {
    const { service, memberships, rbac, logger, tx } = build({
      // Stale pre-lock snapshot: not owner-capable.
      member: { id: 'member-1', assignedRoleId: 'role-old' },
      // Fresh, in-lock read: an admin granted Owner access concurrently, under the same lock.
      txMember: { id: 'member-1', assignedRoleId: 'role-owner' },
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Member', internalRoleId: 'role-lesser' }] },
      roles: { 'role-old': {}, 'role-owner': { isOwnerCapable: true }, 'role-lesser': { permissionCount: 1 } },
    });

    await expect(service.provision({ ...DATA, claims: { roles: ['Member'] } })).resolves.toBeUndefined();

    // The guard must check the fresh (in-lock) role, not the stale pre-lock snapshot.
    expect(rbac.getRoleById).toHaveBeenCalledWith('role-owner', 'org-1', tx);
    expect(rbac.getRoleById).not.toHaveBeenCalledWith('role-old', 'org-1', tx);
    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('owner-capable'));
  });

  it('skips the sync and warns when the membership was removed under the lock between the outer read and the lock', async () => {
    const { service, memberships, logger } = build({
      member: { id: 'member-1', assignedRoleId: 'role-old' },
      txMember: null,
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-old': {}, 'role-admin': {} },
    });

    await expect(service.provision({ ...DATA, claims: { roles: ['Admin'] } })).resolves.toBeUndefined();

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no live membership under lock'));
  });

  it('skips the sync and warns when the membership was soft-removed (deletedAt set) under the lock, the realistic admin-removal race', async () => {
    const { service, memberships, eventLog, logger } = build({
      member: { id: 'member-1', assignedRoleId: 'role-old' },
      txMember: { id: 'member-1', assignedRoleId: 'role-old', deletedAt: REMOVED_AT },
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-old': {}, 'role-admin': {} },
    });

    await expect(service.provision({ ...DATA, claims: { roles: ['Admin'] } })).resolves.toBeUndefined();

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    expect(eventLog.recordInTransaction).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no live membership under lock'));
  });

  it('promotes an existing member to a mapped owner-capable role', async () => {
    const { service, memberships, eventLog, tx, ownerLockOrgs } = build({
      member: { id: 'member-1', assignedRoleId: 'role-old' },
      txMemberEmail: 'existing-member@acme.test',
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-owner' }] },
      roles: { 'role-old': {}, 'role-owner': { isOwnerCapable: true } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(memberships.updateAssignedRole).toHaveBeenCalledWith('member-1', 'role-owner', tx);
    expect(ownerLockOrgs).toEqual(['org-1']);
    expect(eventLog.recordInTransaction).toHaveBeenCalledTimes(1);
    expect(eventLog.recordInTransaction).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        actionKey: 'member.role-changed',
        actorType: 'SYSTEM',
        targetId: 'member-1',
        metadata: {
          userId: 'user-1',
          assignedRoleId: 'role-owner',
          previousRoleId: 'role-old',
          ssoProviderId: 'sso-org-1',
        },
      }),
    );
  });

  it('prefers a mapped owner-capable role over a non-owner role when a new member presents both claims', async () => {
    const { service, memberships, ssoProviders, tx } = build({
      invitation: null,
      roleSyncConfig: {
        claimName: 'roles',
        mappings: [
          { externalValue: 'Developer', internalRoleId: 'role-dev' },
          { externalValue: 'Owner', internalRoleId: 'role-owner' },
        ],
      },
      roles: { 'role-dev': { permissionCount: 5 }, 'role-owner': { isOwnerCapable: true } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Developer', 'Owner'] } });

    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-owner',
      tx,
    );
    expect(ssoProviders.recordRoleSyncDiagnostic).toHaveBeenCalledWith(
      'sso-org-1',
      expect.objectContaining({ resolvedRoleId: 'role-owner', claimValue: 'Owner' }),
    );
  });

  it('promotes an existing member to the owner-capable role when claims map to both it and a non-owner role', async () => {
    const { service, memberships } = build({
      member: { id: 'member-1', assignedRoleId: 'role-old' },
      roleSyncConfig: {
        claimName: 'roles',
        mappings: [
          { externalValue: 'Developer', internalRoleId: 'role-dev' },
          { externalValue: 'Owner', internalRoleId: 'role-owner' },
        ],
      },
      roles: { 'role-old': {}, 'role-dev': { permissionCount: 5 }, 'role-owner': { isOwnerCapable: true } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Developer', 'Owner'] } });

    expect(memberships.updateAssignedRole).toHaveBeenCalledWith('member-1', 'role-owner', expect.anything());
  });

  it('falls back to the default role instead of an owner-capable mapped role for a banned new user', async () => {
    const { service, memberships, logger, tx } = build({
      invitation: null,
      bannedUser: true,
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-owner' }] },
      roles: { 'role-owner': { isOwnerCapable: true } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-member',
      tx,
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('banned'));
  });

  it('applies the next-best mapped role to a banned new user whose claims also map to an owner-capable role', async () => {
    const { service, memberships, ssoProviders, tx } = build({
      invitation: null,
      bannedUser: true,
      roleSyncConfig: {
        claimName: 'roles',
        mappings: [
          { externalValue: 'Developer', internalRoleId: 'role-dev' },
          { externalValue: 'Owner', internalRoleId: 'role-owner' },
        ],
      },
      roles: { 'role-dev': { permissionCount: 5 }, 'role-owner': { isOwnerCapable: true } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Developer', 'Owner'] } });

    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-dev',
      tx,
    );
    expect(ssoProviders.recordRoleSyncDiagnostic).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ resolvedRoleId: 'role-dev' }),
    );
  });

  it('does not promote a banned existing member to an owner-capable mapped role', async () => {
    const { service, memberships, eventLog } = build({
      member: { id: 'member-1', assignedRoleId: 'role-old' },
      bannedUser: true,
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-owner' }] },
      roles: { 'role-old': {}, 'role-owner': { isOwnerCapable: true } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    expect(eventLog.recordInTransaction).not.toHaveBeenCalled();
  });

  it('never syncs the role of an existing owner-capable member, even when the claim resolves to a lesser role, and sign-in still succeeds', async () => {
    const { service, memberships, rbac, roleMappings, logger, tx } = build({
      member: { id: 'member-1', assignedRoleId: 'role-owner' },
      roleSyncConfig: {
        claimName: 'roles',
        mappings: [{ externalValue: 'Member', internalRoleId: 'role-lesser' }],
      },
      roles: {
        'role-owner': { isOwnerCapable: true },
        'role-lesser': { permissionCount: 1 },
      },
    });

    await expect(service.provision({ ...DATA, claims: { roles: ['Member'] } })).resolves.toBeUndefined();

    expect(rbac.getRoleById).toHaveBeenCalledWith('role-owner', 'org-1', tx);
    // Only the pre-lock pre-check; the in-lock owner-capable check short-circuits before resolveMappedRoleId.
    expect(roleMappings.findRoleSyncConfig).toHaveBeenCalledTimes(1);
    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('owner-capable'));
  });

  it('leaves an existing member untouched when no roles claim is configured, and never acquires the owner-management lock', async () => {
    const { service, memberships, ownerLockOrgs } = build({ member: { id: 'member-1', assignedRoleId: 'role-old' } });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    expect(ownerLockOrgs).toEqual([]);
  });

  it('leaves an existing member untouched and never acquires the lock when the claim is present but matches no mapping', async () => {
    const { service, memberships, ownerLockOrgs } = build({
      member: { id: 'member-1', assignedRoleId: 'role-old' },
      roleSyncConfig: { claimName: 'roles', mappings: [] },
    });

    await service.provision({ ...DATA, claims: { roles: ['Unmapped-Value'] } });

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    expect(ownerLockOrgs).toEqual([]);
  });

  it('skips the re-sync and logs a structured warning, without throwing, when the member’s current role is archived or off the catalog', async () => {
    const { service, memberships, logger } = build({
      member: { id: 'member-1', assignedRoleId: 'role-missing' },
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-missing': 'not-found', 'role-admin': { permissionCount: 2 } },
    });

    await expect(service.provision({ ...DATA, claims: { roles: ['Admin'] } })).resolves.toBeUndefined();

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('skipped member with an unavailable current role'),
    );
  });

  it('ignores a mapping that points at a role no longer visible in the catalog, without failing the login', async () => {
    const { service, memberships, tx } = build({
      invitation: null,
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-gone' }] },
      roles: { 'role-gone': 'not-found' },
    });

    await expect(service.provision({ ...DATA, claims: { roles: ['Admin'] } })).resolves.toBeUndefined();

    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-member',
      tx,
    );
  });

  it('tolerates a single-string claim value, not only an array', async () => {
    const { service, memberships, tx } = build({
      invitation: null,
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-admin': {} },
    });

    await service.provision({ ...DATA, claims: { roles: 'Admin' } });

    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-admin',
      tx,
    );
  });
});

describe('SsoProvisioningService role-sync diagnostic write', () => {
  it('records the diagnostic on the provider when a new member is auto-provisioned via a resolved claim', async () => {
    const { service, ssoProviders } = build({
      invitation: null,
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-admin': { permissionCount: 5 } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(ssoProviders.recordRoleSyncDiagnostic).toHaveBeenCalledTimes(1);
    expect(ssoProviders.recordRoleSyncDiagnostic).toHaveBeenCalledWith('sso-org-1', {
      claimValue: 'Admin',
      resolvedRoleId: 'role-admin',
      verifiedAt: expect.any(Date),
    });
  });

  it('records the diagnostic when an existing member is re-synced to a newly mapped role', async () => {
    const { service, ssoProviders } = build({
      member: { id: 'member-1', assignedRoleId: 'role-old' },
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-admin': { permissionCount: 2 } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(ssoProviders.recordRoleSyncDiagnostic).toHaveBeenCalledWith('sso-org-1', {
      claimValue: 'Admin',
      resolvedRoleId: 'role-admin',
      verifiedAt: expect.any(Date),
    });
  });

  it('records the diagnostic even when an existing member is already on the mapped role (resolution still succeeded)', async () => {
    const { service, ssoProviders } = build({
      member: { id: 'member-1', assignedRoleId: 'role-admin' },
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-admin': { permissionCount: 2 } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(ssoProviders.recordRoleSyncDiagnostic).toHaveBeenCalledWith('sso-org-1', {
      claimValue: 'Admin',
      resolvedRoleId: 'role-admin',
      verifiedAt: expect.any(Date),
    });
  });

  it('does not record the diagnostic when no roles claim is configured at all', async () => {
    const { service, ssoProviders } = build({ invitation: null });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(ssoProviders.recordRoleSyncDiagnostic).not.toHaveBeenCalled();
  });

  it('does not record the diagnostic when the claim is present but matches no mapping', async () => {
    const { service, ssoProviders } = build({
      invitation: null,
      roleSyncConfig: { claimName: 'roles', mappings: [] },
    });

    await service.provision({ ...DATA, claims: { roles: ['Unmapped-Value'] } });

    expect(ssoProviders.recordRoleSyncDiagnostic).not.toHaveBeenCalled();
  });

  it('records the diagnostic when a candidate resolves to an owner-capable role', async () => {
    const { service, ssoProviders } = build({
      invitation: null,
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-owner' }] },
      roles: { 'role-owner': { isOwnerCapable: true } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(ssoProviders.recordRoleSyncDiagnostic).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ resolvedRoleId: 'role-owner' }),
    );
  });

  it('does not record the diagnostic when the existing member is owner-capable and re-sync is skipped entirely', async () => {
    const { service, ssoProviders, roleMappings } = build({
      member: { id: 'member-1', assignedRoleId: 'role-owner' },
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Member', internalRoleId: 'role-lesser' }] },
      roles: { 'role-owner': { isOwnerCapable: true }, 'role-lesser': { permissionCount: 1 } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Member'] } });

    // The pre-lock eligibility pre-check still reads the config once to decide whether to take the
    // lock at all (the claim does map to a candidate); resolveMappedRoleId itself is never reached.
    expect(roleMappings.findRoleSyncConfig).toHaveBeenCalledTimes(1);
    expect(ssoProviders.recordRoleSyncDiagnostic).not.toHaveBeenCalled();
  });

  it('records the claim value the IdP actually presented, not an arbitrary mapping row sharing the same resolved role', async () => {
    const { service, ssoProviders } = build({
      invitation: null,
      roleSyncConfig: {
        claimName: 'roles',
        mappings: [
          { externalValue: 'Admin', internalRoleId: 'role-admin' },
          { externalValue: 'Superuser', internalRoleId: 'role-admin' },
        ],
      },
      roles: { 'role-admin': { permissionCount: 5 } },
    });

    // Only 'Superuser' is presented; a reverse `mappings.find` lookup would wrongly pick 'Admin' (first in the array).
    await service.provision({ ...DATA, claims: { roles: ['Superuser'] } });

    expect(ssoProviders.recordRoleSyncDiagnostic).toHaveBeenCalledWith('sso-org-1', {
      claimValue: 'Superuser',
      resolvedRoleId: 'role-admin',
      verifiedAt: expect.any(Date),
    });
  });

  it('never fails or blocks sign-in when the diagnostic write itself fails', async () => {
    const { service, ssoProviders, memberships, logger } = build({
      invitation: null,
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-admin': { permissionCount: 5 } },
    });
    ssoProviders.recordRoleSyncDiagnostic.mockRejectedValue(new Error('db unavailable'));

    await expect(service.provision({ ...DATA, claims: { roles: ['Admin'] } })).resolves.toBeUndefined();
    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-admin',
      expect.anything(),
    );

    await flushMicrotasks();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('db unavailable'));
  });
});

describe('SsoProvisioningService role-sync event log', () => {
  it('writes exactly one member.role-changed event log row, inside the sync transaction, when a role re-sync applies', async () => {
    const { service, eventLog, tx } = build({
      member: { id: 'member-1', assignedRoleId: 'role-old' },
      txMemberEmail: 'existing-member@acme.test',
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-old': {}, 'role-admin': { permissionCount: 2 } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(eventLog.recordInTransaction).toHaveBeenCalledTimes(1);
    expect(eventLog.recordInTransaction).toHaveBeenCalledWith(tx, {
      organizationId: 'org-1',
      tier: 'EVIDENCE',
      durability: 'ATOMIC',
      resource: 'member',
      action: 'role-changed',
      actionKey: 'member.role-changed',
      actorType: 'SYSTEM',
      actorId: null,
      actorLabel: null,
      targetId: 'member-1',
      targetLabel: 'existing-member@acme.test',
      outcome: 'SUCCEEDED',
      requestId: null,
      metadata: { userId: 'user-1', assignedRoleId: 'role-admin', previousRoleId: 'role-old', ssoProviderId: 'sso-org-1' },
    });
  });

  it('writes no event log row when the re-sync is a no-op (mapped role equals the current role)', async () => {
    const { service, eventLog } = build({
      member: { id: 'member-1', assignedRoleId: 'role-admin' },
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-admin': { permissionCount: 2 } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(eventLog.recordInTransaction).not.toHaveBeenCalled();
  });

  it('writes a member.role-changed event log row for a new member provisioned via domain match with a mapped role', async () => {
    const { service, eventLog, tx } = build({
      invitation: null,
      txMemberEmail: 'new.user@example.com',
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-admin': { permissionCount: 5 } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(rowsOf(eventLog, 'member.role-changed')).toHaveLength(1);
    expect(eventLog.recordInTransaction).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        actionKey: 'member.role-changed',
        actorType: 'SYSTEM',
        targetId: 'member-1',
        metadata: { userId: 'user-1', assignedRoleId: 'role-admin', ssoProviderId: 'sso-org-1', initialGrant: true },
      }),
    );
  });

  it('writes no role-changed row for a domain-match member with no mapped role or for an invitation acceptance', async () => {
    const domainMatch = build({ invitation: null });
    await domainMatch.service.provision(DATA);
    expect(rowsOf(domainMatch.eventLog, 'member.role-changed')).toHaveLength(0);

    const invited = build({
      invitation: { id: 'inv-1', assignedRoleId: 'role-custom' },
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-admin': { permissionCount: 5 } },
    });
    await invited.service.provision({ ...DATA, claims: { roles: ['Admin'] } });
    expect(rowsOf(invited.eventLog, 'member.role-changed')).toHaveLength(0);
  });

  it('rolls back the role update when the event log write fails, keeping the role change and the audit row atomic', async () => {
    const { service, memberships, eventLog } = build({
      member: { id: 'member-1', assignedRoleId: 'role-old' },
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-old': {}, 'role-admin': { permissionCount: 2 } },
    });
    eventLog.recordInTransaction.mockRejectedValue(new Error('event log unavailable'));

    // withOwnerLock in this fixture runs the callback directly (no real Prisma transaction), so a
    // thrown error here propagates out of provision() exactly as a real transaction rollback would.
    await expect(service.provision({ ...DATA, claims: { roles: ['Admin'] } })).rejects.toThrow('event log unavailable');
    expect(memberships.updateAssignedRole).toHaveBeenCalledWith('member-1', 'role-admin', expect.anything());
  });
});

describe('SsoProvisioningService.provision default role', () => {
  const withDefaultRole = { domain: 'example.com', exactDomain: false, defaultRoleId: 'role-default' };

  it('creates the membership with the default role of the provider when no invitation and no mapped role apply', async () => {
    const { service, memberships, eventLog, eventBus, rbac, tx } = build({
      invitation: null,
      provisioningRule: withDefaultRole,
      txMemberEmail: NORMALIZED_EMAIL,
    });

    await service.provision(DATA);

    expect(rbac.getRoleById).toHaveBeenCalledWith('role-default', 'org-1', tx);
    expect(memberships.create).toHaveBeenCalledTimes(1);
    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-default',
      tx,
    );
    expect(rowsOf(eventLog, 'member.role-changed')).toHaveLength(1);
    expect(eventLog.recordInTransaction).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        actionKey: 'member.role-changed',
        metadata: {
          userId: 'user-1',
          assignedRoleId: 'role-default',
          ssoProviderId: 'sso-org-1',
          initialGrant: true,
          ssoDefaultRole: true,
        },
      }),
    );
    expect(eventBus.emit).toHaveBeenCalledWith('member.added', expectedEvent);
  });

  it('prefers a mapped role over the default role', async () => {
    const { service, memberships, eventLog, tx } = build({
      invitation: null,
      provisioningRule: withDefaultRole,
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-admin': { permissionCount: 5 } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-admin',
      tx,
    );
    expect(eventLog.recordInTransaction).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        metadata: { userId: 'user-1', assignedRoleId: 'role-admin', ssoProviderId: 'sso-org-1', initialGrant: true },
      }),
    );
  });

  it('keeps the role of the invitation when the provider has a default role', async () => {
    const { service, memberships, eventLog, tx } = build({
      invitation: { id: 'inv-1', assignedRoleId: 'role-custom' },
      provisioningRule: withDefaultRole,
    });

    await service.provision(DATA);

    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-custom',
      tx,
    );
    expect(rowsOf(eventLog, 'member.role-changed')).toHaveLength(0);
  });

  it('uses the system Member role and records no role event when the provider has no default role', async () => {
    const { service, memberships, eventLog, rbac, tx } = build({
      invitation: null,
      provisioningRule: { domain: 'example.com', exactDomain: false, defaultRoleId: null },
    });

    await service.provision(DATA);

    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-member',
      tx,
    );
    expect(rbac.getRoleById).not.toHaveBeenCalled();
    expect(rowsOf(eventLog, 'member.role-changed')).toHaveLength(0);
  });

  it('creates no membership and warns when the default role is not in the catalog', async () => {
    const { service, memberships, eventBus, eventLog, logger } = build({
      invitation: null,
      provisioningRule: withDefaultRole,
      roles: { 'role-default': 'not-found' },
    });

    await expect(service.provision(DATA)).resolves.toBeUndefined();

    expect(memberships.create).not.toHaveBeenCalled();
    expect(eventLog.recordInTransaction).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'SSO default role=role-default of provider=sso-org-1 is unavailable in org=org-1; no auto-join',
    );
  });

  it('creates no membership and warns when the default role is owner-capable', async () => {
    const { service, memberships, eventBus, eventLog, logger } = build({
      invitation: null,
      provisioningRule: withDefaultRole,
      roles: { 'role-default': { isOwnerCapable: true } },
    });

    await expect(service.provision(DATA)).resolves.toBeUndefined();

    expect(memberships.create).not.toHaveBeenCalled();
    expect(eventLog.recordInTransaction).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'SSO default role=role-default of provider=sso-org-1 is owner-capable; no auto-join',
    );
  });

  it('rethrows an unexpected error from the default role read', async () => {
    const { service, memberships, rbac } = build({ invitation: null, provisioningRule: withDefaultRole });
    rbac.getRoleById.mockRejectedValue(new Error('db unavailable'));

    await expect(service.provision(DATA)).rejects.toThrow('db unavailable');
    expect(memberships.create).not.toHaveBeenCalled();
  });

  it('applies the default role that the provider holds under the owner lock, not the one read before the lock', async () => {
    const { service, memberships, ssoProviders, tx } = build({ invitation: null, provisioningRule: withDefaultRole });
    ssoProviders.findProvisioningRule.mockImplementation((_providerId: string, txArg?: Prisma.TransactionClient) =>
      Promise.resolve(txArg ? { ...withDefaultRole, defaultRoleId: 'role-changed' } : withDefaultRole),
    );

    await service.provision(DATA);

    expect(memberships.create).toHaveBeenCalledTimes(1);
    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-changed',
      tx,
    );
    expect(ssoProviders.findProvisioningRule).toHaveBeenCalledWith('sso-org-1', tx);
  });

  it.each([
    ['is gone', null],
    ['no longer matches the email domain', { domain: 'other.example', exactDomain: false, defaultRoleId: null }],
  ])('creates no membership when the provider rule %s under the owner lock', async (_case, lockedRule) => {
    const { service, memberships, eventBus, eventLog, ssoProviders, logger, ownerLockOrgs } = build({
      invitation: null,
    });
    ssoProviders.findProvisioningRule.mockImplementation((_providerId: string, txArg?: Prisma.TransactionClient) =>
      Promise.resolve(txArg ? lockedRule : { domain: 'example.com', exactDomain: false, defaultRoleId: null }),
    );

    await service.provision(DATA);

    expect(ownerLockOrgs).toEqual(['org-1']);
    expect(memberships.create).not.toHaveBeenCalled();
    expect(eventLog.recordInTransaction).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      'SSO provider rule changed before the lock user=user-1 org=org-1; no auto-join',
    );
  });

  it('does not move a member that exists to the default role', async () => {
    const { service, memberships, eventLog } = build({
      member: { id: 'member-1', assignedRoleId: 'role-member' },
      provisioningRule: withDefaultRole,
    });

    await service.provision(DATA);

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    expect(memberships.create).not.toHaveBeenCalled();
    expect(eventLog.recordInTransaction).not.toHaveBeenCalled();
  });
});

describe('SsoProvisioningService demotion on a missing claim', () => {
  const SUPPORT_MAPPING = [{ externalValue: 'support', internalRoleId: 'role-support' }];
  const DEMOTION: SsoDemotionRule = { defaultRoleId: 'role-basic', claimForwarded: true };

  function buildDemotion(
    overrides: {
      assignedRoleId?: string;
      mappings?: { externalValue: string; internalRoleId: string }[];
      demotion?: SsoDemotionRule | null;
      roles?: Record<string, RoleFixture | 'not-found'>;
      provisioningRule?: SsoProvisioningRule;
    } = {},
  ) {
    return build({
      provisioningRule: overrides.provisioningRule,
      member: { id: 'm-1', assignedRoleId: overrides.assignedRoleId ?? 'role-support' },
      roleSyncConfig: {
        claimName: 'roles',
        mappings: overrides.mappings ?? SUPPORT_MAPPING,
        demotion: overrides.demotion === undefined ? DEMOTION : overrides.demotion,
      },
      roles: overrides.roles ?? { 'role-support': {}, 'role-basic': {} },
    });
  }

  it('moves the member to the default role when the claim is absent', async () => {
    const { service, memberships, eventLog, tx } = buildDemotion();

    await service.provision({ ...DATA, claims: {} });

    expect(memberships.updateAssignedRole).toHaveBeenCalledExactlyOnceWith('m-1', 'role-basic', tx);
    expect(eventLog.recordInTransaction).toHaveBeenCalledExactlyOnceWith(
      tx,
      expect.objectContaining({
        actionKey: 'member.role-changed',
        metadata: {
          userId: 'user-1',
          assignedRoleId: 'role-basic',
          previousRoleId: 'role-support',
          ssoProviderId: 'sso-org-1',
          demotedOnMissingClaim: true,
        },
      }),
    );
  });

  it('moves the member to the default role when the claim holds no mapped value', async () => {
    const { service, memberships, eventLog, tx } = buildDemotion();

    await service.provision({ ...DATA, claims: { roles: ['other'] } });

    expect(memberships.updateAssignedRole).toHaveBeenCalledExactlyOnceWith('m-1', 'role-basic', tx);
    expect(eventLog.recordInTransaction).toHaveBeenCalledExactlyOnceWith(
      tx,
      expect.objectContaining({ metadata: expect.objectContaining({ demotedOnMissingClaim: true }) }),
    );
  });

  it('never demotes an owner-capable member', async () => {
    const { service, memberships, eventLog } = buildDemotion({
      roles: { 'role-support': { isOwnerCapable: true }, 'role-basic': {} },
    });

    await expect(service.provision({ ...DATA, claims: {} })).resolves.toBeUndefined();

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    expect(eventLog.recordInTransaction).not.toHaveBeenCalled();
  });

  it('leaves the member as is with the option off', async () => {
    const { service, memberships, ownerLockOrgs } = buildDemotion({ demotion: null });

    await service.provision({ ...DATA, claims: {} });

    expect(ownerLockOrgs).toEqual([]);
    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
  });

  it('is a no-op for a member on the default role', async () => {
    const { service, memberships, eventLog } = buildDemotion({ assignedRoleId: 'role-basic' });

    await service.provision({ ...DATA, claims: {} });

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    expect(eventLog.recordInTransaction).not.toHaveBeenCalled();
  });

  it('is a no-op for a member on the default role when the stored config does not forward the claim', async () => {
    const { service, memberships, eventLog } = buildDemotion({
      assignedRoleId: 'role-basic',
      demotion: { defaultRoleId: 'role-basic', claimForwarded: false },
    });

    await expect(service.provision({ ...DATA, claims: {} })).resolves.toBeUndefined();

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    expect(eventLog.recordInTransaction).not.toHaveBeenCalled();
  });

  it('throws and changes no role when the stored config does not forward the claim', async () => {
    const { service, memberships } = buildDemotion({
      demotion: { defaultRoleId: 'role-basic', claimForwarded: false },
    });

    await expect(service.provision({ ...DATA, claims: {} })).rejects.toThrow(
      'SSO demotion cannot run for user=user-1 org=org-1: the stored config of provider=sso-org-1 does not forward the roles claim',
    );

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
  });

  it('does not refuse an owner-capable member when the stored config does not forward the claim', async () => {
    const { service, memberships, eventLog } = buildDemotion({
      demotion: { defaultRoleId: 'role-basic', claimForwarded: false },
      roles: { 'role-support': { isOwnerCapable: true }, 'role-basic': {} },
    });

    await expect(service.provision({ ...DATA, claims: {} })).resolves.toBeUndefined();

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    expect(eventLog.recordInTransaction).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'missing',
      demotion: { defaultRoleId: null, claimForwarded: true },
      roles: { 'role-support': {} },
      message: 'SSO demotion cannot run for user=user-1 org=org-1: provider=sso-org-1 has no default role',
    },
    {
      label: 'unavailable',
      demotion: DEMOTION,
      roles: { 'role-support': {}, 'role-basic': 'not-found' as const },
      message:
        'SSO demotion cannot run for user=user-1 org=org-1: the default role=role-basic of provider=sso-org-1 is unavailable',
    },
    {
      label: 'owner-capable',
      demotion: DEMOTION,
      roles: { 'role-support': {}, 'role-basic': { isOwnerCapable: true } },
      message:
        'SSO demotion cannot run for user=user-1 org=org-1: the default role=role-basic of provider=sso-org-1 is owner-capable',
    },
  ])('throws and changes no role when the default role is $label', async ({ demotion, roles, message }) => {
    const { service, memberships, eventLog } = buildDemotion({ demotion, roles });

    await expect(service.provision({ ...DATA, claims: {} })).rejects.toThrow(message);

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    expect(eventLog.recordInTransaction).not.toHaveBeenCalled();
  });

  it('does not demote when the provider has no mapping', async () => {
    const { service, memberships, ownerLockOrgs } = buildDemotion({ mappings: [] });

    await service.provision({ ...DATA, claims: {} });

    expect(ownerLockOrgs).toEqual([]);
    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
  });

  it('applies the mapped role, not the default role, when a claim value maps', async () => {
    const { service, memberships, eventLog, tx } = buildDemotion({ assignedRoleId: 'role-basic' });

    await service.provision({ ...DATA, claims: { roles: ['support'] } });

    expect(memberships.updateAssignedRole).toHaveBeenCalledExactlyOnceWith('m-1', 'role-support', tx);
    expect(eventLog.recordInTransaction).toHaveBeenCalledExactlyOnceWith(
      tx,
      expect.objectContaining({
        metadata: {
          userId: 'user-1',
          assignedRoleId: 'role-support',
          previousRoleId: 'role-basic',
          ssoProviderId: 'sso-org-1',
        },
      }),
    );
  });

  it('demotes when the one mapped role is not in the catalog', async () => {
    const { service, memberships, tx } = buildDemotion({
      assignedRoleId: 'role-other',
      roles: { 'role-support': 'not-found', 'role-basic': {}, 'role-other': {} },
    });

    await service.provision({ ...DATA, claims: { roles: ['support'] } });

    expect(memberships.updateAssignedRole).toHaveBeenCalledExactlyOnceWith('m-1', 'role-basic', tx);
  });

  it('throws when the mapped role is not in the catalog and the stored config does not forward the claim', async () => {
    const { service, memberships } = buildDemotion({
      assignedRoleId: 'role-other',
      demotion: { defaultRoleId: 'role-basic', claimForwarded: false },
      roles: { 'role-support': 'not-found', 'role-basic': {}, 'role-other': {} },
    });

    await expect(service.provision({ ...DATA, claims: { roles: ['support'] } })).rejects.toThrow(
      'does not forward the roles claim',
    );

    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
  });

  it('does not demote the member when a save turned demotion off before the lock was held', async () => {
    const { service, memberships, roleMappings, ownerLockOrgs, tx } = buildDemotion();
    const config = { claimName: 'roles', mappings: SUPPORT_MAPPING, demotion: DEMOTION };
    roleMappings.findRoleSyncConfig.mockImplementation((_providerId: string, txArg?: Prisma.TransactionClient) =>
      Promise.resolve(txArg ? { ...config, demotion: null } : config),
    );

    await expect(service.provision({ ...DATA, claims: {} })).resolves.toBeUndefined();

    expect(ownerLockOrgs).toEqual(['org-1']);
    expect(roleMappings.findRoleSyncConfig).toHaveBeenCalledWith('sso-org-1', tx);
    expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
  });

  describe('for an exact provider and a member on a subdomain', () => {
    const EXACT_RULE = { domain: 'example.com', exactDomain: true, defaultRoleId: 'role-basic' };
    const SUBDOMAIN_MEMBER = { ...DATA, email: 'new.user@eu.example.com', claims: {} };

    it('does not demote the member and does not refuse the sign-in when the claim is absent', async () => {
      const { service, memberships, ownerLockOrgs } = buildDemotion({ provisioningRule: EXACT_RULE });

      await expect(service.provision(SUBDOMAIN_MEMBER)).resolves.toBeUndefined();

      expect(ownerLockOrgs).toEqual([]);
      expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    });

    it('does not refuse the sign-in when the stored config does not forward the claim', async () => {
      const { service, memberships } = buildDemotion({
        provisioningRule: EXACT_RULE,
        demotion: { defaultRoleId: 'role-basic', claimForwarded: false },
      });

      await expect(service.provision(SUBDOMAIN_MEMBER)).resolves.toBeUndefined();

      expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    });

    it('does not demote the member when a save made the provider exact before the lock was held', async () => {
      const { service, memberships, ssoProviders, ownerLockOrgs, tx } = buildDemotion();
      ssoProviders.findProvisioningRule.mockImplementation((_providerId: string, txArg?: Prisma.TransactionClient) =>
        Promise.resolve(txArg ? EXACT_RULE : { ...EXACT_RULE, exactDomain: false }),
      );

      await expect(service.provision(SUBDOMAIN_MEMBER)).resolves.toBeUndefined();

      expect(ownerLockOrgs).toEqual(['org-1']);
      expect(ssoProviders.findProvisioningRule).toHaveBeenCalledWith('sso-org-1', tx);
      expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
    });

    it('still demotes a member on the exact domain', async () => {
      const { service, memberships, tx } = buildDemotion({ provisioningRule: EXACT_RULE });

      await service.provision({ ...DATA, claims: {} });

      expect(memberships.updateAssignedRole).toHaveBeenCalledExactlyOnceWith('m-1', 'role-basic', tx);
    });
  });

  describe('through the provisioning adapter', () => {
    const provisionData = {
      user: { id: DATA.userId, email: DATA.email },
      provider: { providerId: DATA.providerId, organizationId: DATA.organizationId, domain: DATA.domain },
      userInfo: {},
    };

    function buildAdapter(strict: boolean) {
      const { service, memberships } = buildDemotion({ demotion: { defaultRoleId: null, claimForwarded: true } });
      const prismaClient = { ssoProvider: { findUnique: vi.fn().mockResolvedValue({ strict }) } };
      const adapter = createSsoProvisionUserAdapter(prismaClient as never, (data) => service.provision(data));
      return { adapter, memberships };
    }

    it('refuses the sign-in of a strict provider when the demotion cannot run', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { adapter, memberships } = buildAdapter(true);

      await expect(adapter(provisionData)).rejects.toMatchObject({
        status: 'FORBIDDEN',
        body: { code: 'SSO_PROVISIONING_FAILED' },
      });

      expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it('lets the sign-in of a provider that is not strict continue when the demotion cannot run', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { adapter, memberships } = buildAdapter(false);

      await expect(adapter(provisionData)).resolves.toBeUndefined();

      expect(memberships.updateAssignedRole).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });
  });
});

describe('storedConfigForwardsClaim', () => {
  it('is true when mapping.extraFields has the claim name as a value', () => {
    const config = JSON.stringify({ clientId: 'client-1', mapping: { extraFields: { roles: 'roles' } } });

    expect(storedConfigForwardsClaim(config, 'roles')).toBe(true);
  });

  it.each([
    ['null', null],
    ['text that is not JSON', '{not json'],
    ['a config with no mapping', JSON.stringify({ clientId: 'client-1' })],
    ['a mapping with another claim', JSON.stringify({ mapping: { extraFields: { groups: 'groups' } } })],
  ])('is false for %s', (_label, config) => {
    expect(storedConfigForwardsClaim(config, 'roles')).toBe(false);
  });
});

describe('SsoProvisioningService multi-claim resolution with a custom organization role', () => {
  const SYNTHETIC_PLUGINS: readonly PluginPermissionSource[] = [
    {
      plugin: {
        id: 'synthetic-ops',
        permissions: [
          { resource: 'synthetic-ops', action: 'read', description: 'Read', audit: 'read-only', scope: 'operator' },
          {
            resource: 'synthetic-ops',
            action: 'provision',
            description: 'Provision',
            audit: 'mutating',
            scope: 'operator',
          },
          { resource: 'synthetic-ops', action: 'manage', description: 'Manage', audit: 'mutating', scope: 'operator' },
        ],
      },
    },
  ];

  const SYNTHETIC_OPS_KEYS = ['synthetic-ops:read', 'synthetic-ops:provision', 'synthetic-ops:manage'];

  const HUB_MAPPINGS = [
    { externalValue: 'hydraos.admin', internalRoleId: 'role-admin' },
    { externalValue: 'hydraos.operator', internalRoleId: 'role-operator' },
    { externalValue: 'hydraos.synthetic-ops', internalRoleId: 'role-synthetic-ops' },
    { externalValue: 'hydraos.reader', internalRoleId: 'role-reader' },
  ];

  async function buildWithSyntheticCatalogPermissions() {
    const permissions = mergePluginPermissions(CORE_APP_PERMISSIONS, SYNTHETIC_PLUGINS);
    const systemRoles = buildSystemRoles(SYNTHETIC_PLUGINS);
    const operatorRole = systemRoles.find((role) => role.slug === 'operator');
    if (!operatorRole) {
      throw new Error('the operator system role is missing');
    }
    const syntheticOpsRole = {
      slug: 'synthetic-ops',
      permissions: [...operatorRole.permissions, ...SYNTHETIC_OPS_KEYS],
    };
    const storedRoles = [
      ...systemRoles.map((r) => ({
        id: `role-${r.slug}`,
        slug: r.slug,
        isSystem: true,
        organizationId: null,
        archivedAt: null,
        rolePermissions: r.permissions.map((key) => {
          const [resource, action] = key.split(':');
          return { permission: { resource, action } };
        }),
      })),
      {
        id: 'role-synthetic-ops',
        slug: syntheticOpsRole.slug,
        isSystem: false,
        organizationId: DATA.organizationId,
        archivedAt: null,
        rolePermissions: syntheticOpsRole.permissions.map((key) => {
          const [resource, action] = key.split(':');
          return { permission: { resource, action } };
        }),
      },
    ];

    const rbacPrisma = {
      organizationMemberRole: {
        findUnique: vi.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(storedRoles.find((role) => role.id === where.id) ?? null),
        ),
      },
    };
    const realRbac = new RbacService(rbacPrisma as never, { permissions, systemRoles });

    const rolesFixture: Record<string, RoleFixture> = {};
    for (const role of storedRoles) {
      const resolved = await realRbac.getRoleById(role.id, DATA.organizationId);
      rolesFixture[role.id] = {
        isOwnerCapable: resolved.isOwnerCapable,
        permissionCount: rolePermissionKeys(resolved).length,
      };
    }

    return {
      ...build({
        invitation: null,
        roleSyncConfig: { claimName: 'groups', mappings: HUB_MAPPINGS },
        roles: rolesFixture,
      }),
      rolesFixture,
    };
  }

  it.each([
    ['operator then synthetic-ops', ['hydraos.operator', 'hydraos.synthetic-ops']],
    ['synthetic-ops then operator', ['hydraos.synthetic-ops', 'hydraos.operator']],
    ['reader, operator, and synthetic-ops', ['hydraos.reader', 'hydraos.operator', 'hydraos.synthetic-ops']],
  ])('selects the custom organization role over operator when claims are %s', async (_label, groups) => {
    const { service, memberships, tx, rolesFixture } = await buildWithSyntheticCatalogPermissions();

    expect(rolesFixture['role-synthetic-ops']?.permissionCount).toBe(
      (rolesFixture['role-operator']?.permissionCount ?? 0) + 3,
    );

    await service.provision({ ...DATA, claims: { groups } });

    expect(memberships.create).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      OrganizationMembershipRole.Member,
      'role-synthetic-ops',
      tx,
    );
  });

  it.each([
    ['admin then synthetic-ops', ['hydraos.admin', 'hydraos.synthetic-ops']],
    ['synthetic-ops then admin', ['hydraos.synthetic-ops', 'hydraos.admin']],
  ])(
    'selects admin when paired with the custom organization role (%s) because admin holds more catalog permissions',
    async (_label, groups) => {
      const { service, memberships, tx, rolesFixture } = await buildWithSyntheticCatalogPermissions();

      expect(rolesFixture['role-admin']?.permissionCount).toBeGreaterThan(
        rolesFixture['role-synthetic-ops']?.permissionCount ?? 0,
      );

      await service.provision({ ...DATA, claims: { groups } });

      expect(memberships.create).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        OrganizationMembershipRole.Member,
        'role-admin',
        tx,
      );
    },
  );
});

describe('SsoProvisioningService member.joined event log', () => {
  const joinedBase = {
    organizationId: 'org-1',
    tier: 'EVIDENCE',
    durability: 'ATOMIC',
    resource: 'member',
    action: 'joined',
    actionKey: 'member.joined',
    actorType: 'UI',
    actorId: 'user-1',
    actorLabel: NORMALIZED_EMAIL,
    apiKeyId: null,
    apiKeyLabel: null,
    targetLabel: NORMALIZED_EMAIL,
    outcome: 'SUCCEEDED',
    requestId: 'req-1',
    method: 'GET',
    path: '/api/v1/auth/sso/callback/sso-org-1',
    ipAddress: '203.0.113.7',
    userAgent: 'test-agent',
  };

  it('writes one member.joined row inside the transaction when a domain match auto-joins the user', async () => {
    const { service, eventLog, memberships, tx } = build({ invitation: null });

    await service.provision(DATA);

    expect(rowsOf(eventLog, 'member.joined')).toEqual([
      [
        tx,
        {
          ...joinedBase,
          targetId: 'member-1',
          metadata: { via: 'sso', providerId: 'sso-org-1', assignedRoleId: 'role-member' },
        },
      ],
    ]);
    expect(memberships.create.mock.invocationCallOrder[0]).toBeLessThan(
      eventLog.recordInTransaction.mock.invocationCallOrder[0],
    );
  });

  it('writes a null request id when the callback has no request store', async () => {
    const { service, eventLog, contextService, tx } = build({ invitation: null });
    contextService.requestId = undefined;
    contextService.requestFields.mockReturnValue({ method: null, path: null, ipAddress: null, userAgent: null });

    await service.provision(DATA);

    expect(rowsOf(eventLog, 'member.joined')).toEqual([
      [
        tx,
        {
          ...joinedBase,
          requestId: null,
          method: null,
          path: null,
          ipAddress: null,
          userAgent: null,
          targetId: 'member-1',
          metadata: { via: 'sso', providerId: 'sso-org-1', assignedRoleId: 'role-member' },
        },
      ],
    ]);
  });

  it('names the granted role of a mapped auto-join on the joined row', async () => {
    const { service, eventLog } = build({
      invitation: null,
      roleSyncConfig: { claimName: 'roles', mappings: [{ externalValue: 'Admin', internalRoleId: 'role-admin' }] },
      roles: { 'role-admin': { permissionCount: 5 } },
    });

    await service.provision({ ...DATA, claims: { roles: ['Admin'] } });

    expect(rowsOf(eventLog, 'member.joined')).toEqual([
      [expect.anything(), expect.objectContaining({ metadata: { via: 'sso', providerId: 'sso-org-1', assignedRoleId: 'role-admin' } })],
    ]);
  });

  it('writes one member.joined row targeting the invitation when an SSO sign-in claims it', async () => {
    const { service, eventLog, tx } = build({ invitation: { id: 'inv-1', assignedRoleId: 'role-custom' } });

    await service.provision(DATA);

    expect(rowsOf(eventLog, 'member.joined')).toEqual([
      [
        tx,
        {
          ...joinedBase,
          targetId: 'inv-1',
          metadata: { via: 'sso', providerId: 'sso-org-1', assignedRoleId: 'role-custom' },
        },
      ],
    ]);
  });

  it('writes no joined row when no membership is created', async () => {
    const existing = build({ member: { id: 'member-1' } });
    await existing.service.provision(DATA);
    const removed = build({ removedMember: { id: 'member-1' } });
    await removed.service.provision(DATA);
    const mismatch = build({ provisioningRule: { domain: 'other.com', exactDomain: false, defaultRoleId: null } });
    await mismatch.service.provision(DATA);
    const lostClaim = build({ invitation: { id: 'inv-1', assignedRoleId: 'role-custom' }, claimWins: false });
    await lostClaim.service.provision(DATA);
    const racedAutoJoin = build({ invitation: null, txMember: { id: 'member-1' } });
    await racedAutoJoin.service.provision(DATA);

    for (const { eventLog } of [existing, removed, mismatch, lostClaim, racedAutoJoin]) {
      expect(rowsOf(eventLog, 'member.joined')).toHaveLength(0);
    }
  });

  it('rolls the membership back when the joined row cannot be written, for both paths', async () => {
    const auto = build({ invitation: null });
    auto.eventLog.recordInTransaction.mockRejectedValue(new Error('event log unavailable'));
    await expect(auto.service.provision(DATA)).rejects.toThrow('event log unavailable');
    expect(auto.eventBus.emit).not.toHaveBeenCalled();

    const invited = build({ invitation: { id: 'inv-1', assignedRoleId: 'role-custom' } });
    invited.eventLog.recordInTransaction.mockRejectedValue(new Error('event log unavailable'));
    await expect(invited.service.provision(DATA)).rejects.toThrow('event log unavailable');
    expect(invited.eventBus.emit).not.toHaveBeenCalled();
  });
});
