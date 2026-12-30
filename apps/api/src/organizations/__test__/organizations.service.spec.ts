import { organizationSsoProviderId } from '@hydrahost/plugin-sdk';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { type PermissionDefinition, RbacResolverService } from '@repo/auth/rbac';
import { OrganizationMembershipRole, TenantType } from '@repo/database';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ssoStaffRuleFor } from '../../common/authz/__test__/staff-rule-test-helpers';
import { OperatorAudienceService, type SessionFacts } from '../../common/authz/operator-audience';
import { DesignationOperatorPolicy } from '../../common/authz/operator-policy';
import { NoStaffPolicy, type StaffCandidate } from '../../common/authz/staff-policy';
import { ContextService } from '../../common/context/context.service';
import { DeploymentProjectRecord } from '../../deployments/deployment-project.record';
import { OrganizationsService } from '../organizations.service';

vi.mock('@hydrahost/plugins-config', async (importOriginal) => {
  const { withOperatorScopeFixture } = await import('../../../test/support/operator-scope-fixture');
  return withOperatorScopeFixture(await importOriginal<typeof import('@hydrahost/plugins-config')>());
});

const { Owner, Member } = OrganizationMembershipRole;

const ALL_ORGANIZATIONS = [
  { id: 'org-demand', name: 'Demand' },
  { id: 'org-supply', name: 'Supply' },
];

function build(opts: {
  callerRole?: OrganizationMembershipRole;
  allowedTypes?: TenantType[];
  membership?: unknown;
  sessionCache?: unknown;
  memberships?: unknown[];
  rbacResolver?: Pick<RbacResolverService, 'resolveEffectivePermissions'>;
  operatorAudience?: Pick<OperatorAudienceService, 'isOperatorAudience' | 'staffRoleQualifies'>;
  sessionOnlyFacts?: SessionFacts;
  currentSession?: { id: string; token: string } | null;
  setActiveCount?: number;
  onStaffHost?: boolean;
  isOperatorAudience?: boolean;
  supplyOrganizations?: { id: string; name: string; devicesAsSupplier: { id: string }[] }[];
}) {
  const repo = {
    listMembershipsForUser: vi.fn().mockResolvedValue(opts.memberships ?? []),
    createOrganization: vi.fn().mockResolvedValue({ id: 'org-1', name: 'Org', tenantType: TenantType.DemandCustomer }),
    updateOrganization: vi.fn().mockResolvedValue({ id: 'org-1' }),
    findOrganizationById: vi
      .fn()
      .mockResolvedValue({ id: 'org-1', name: 'Org', logo: null, email: null, country: null, metadata: null }),
    findMembership: vi.fn().mockResolvedValue(opts.membership ?? null),
    setActiveOrganizationForSession: vi.fn().mockResolvedValue({ count: opts.setActiveCount ?? 1 }),
    findAllActiveOrganizations: vi.fn().mockResolvedValue(ALL_ORGANIZATIONS),
    findSupplyOrganizationsWithDeviceCount: vi.fn().mockResolvedValue(opts.supplyOrganizations ?? []),
  };
  const ctx = {
    role: opts.callerRole ?? Owner,
    organizationId: 'org-1',
    userId: 'u1',
    sessionOnlyFacts: opts.sessionOnlyFacts,
    get requireCurrentSession() {
      const session = opts.currentSession === undefined ? { id: 'sess-a', token: 'tok-a' } : opts.currentSession;
      if (!session) throw new UnauthorizedException('Current session context is missing');
      return session;
    },
    onStaffHost: opts.onStaffHost ?? false,
    isOperatorAudience: opts.isOperatorAudience ?? false,
    requirePermission: vi.fn((_resource: string, _action: string) => {
      if ((opts.callerRole ?? Owner) === Member) throw new ForbiddenException('missing permission');
    }),
    requireOperatorPermission: ContextService.prototype.requireOperatorPermission,
    buildAuditPayload: vi.fn(() => ({ triggeredBy: 'u1', triggeredByEmail: 'a@example.com', organizationId: 'org-1' })),
    actorFields: vi.fn(() => ({
      actorType: 'UI',
      actorId: 'u1',
      actorLabel: 'a@example.com',
      apiKeyId: null,
      apiKeyLabel: null,
    })),
    requestFields: vi.fn(() => ({ method: 'PATCH', path: '/api/v1/organizations', ipAddress: null, userAgent: null })),
    requestId: 'req-1',
    finalizeIntents: vi.fn(),
  } as unknown as ContextService;
  const allowedOrgTypes = { getAllowedOrgTypes: () => opts.allowedTypes ?? [TenantType.DemandCustomer] };
  const logger = { warn: vi.fn(), log: vi.fn() };
  const rbacResolver = opts.rbacResolver ?? {
    resolveEffectivePermissions: vi.fn().mockResolvedValue(new Set<string>()),
  };
  const operatorAudience =
    opts.operatorAudience ?? new OperatorAudienceService(new DesignationOperatorPolicy(), new NoStaffPolicy());
  const membershipsRepo = {
    create: vi.fn().mockResolvedValue({}),
    requireSystemRoleId: vi.fn().mockResolvedValue('role-owner'),
    countLiveOwnedOrganizations: vi.fn().mockResolvedValue(0),
  };
  const prisma = {
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ $executeRaw: vi.fn() })),
    contact: { findMany: vi.fn().mockResolvedValue([]) },
  };
  const eventLog = { recordInTransaction: vi.fn().mockResolvedValue(undefined) };
  const service = new OrganizationsService(
    repo as never,
    membershipsRepo as never,
    { emit: vi.fn() } as never,
    ctx,
    (opts.sessionCache ?? null) as never,
    allowedOrgTypes as never,
    rbacResolver as never,
    operatorAudience,
    prisma as never,
    eventLog as never,
    logger as never,
  );
  return { service, repo, logger, ctx, eventLog, membershipsRepo, prisma };
}

describe('OrganizationsService.listForUser role projection', () => {
  it('shows mixed tenant roles and redacts pure operator-scope roles', async () => {
    const tenantRole = {
      id: 'role-tenant',
      name: 'Member',
      slug: 'member',
      rolePermissions: [{ permission: { resource: 'device', action: 'read' } }],
    };
    const mixedRole = {
      id: 'role-mixed',
      name: 'Hybrid',
      slug: 'hybrid',
      rolePermissions: [
        { permission: { resource: 'device', action: 'read' } },
        { permission: { resource: 'fixture-ops', action: 'read' } },
      ],
    };
    const operatorRole = {
      id: 'role-operator',
      name: 'Ops Only',
      slug: 'ops',
      rolePermissions: [{ permission: { resource: 'fixture-ops', action: 'read' } }],
    };
    const { service } = build({
      memberships: [
        {
          organization: {
            id: 'org-tenant',
            name: 'Tenant',
            tenantType: TenantType.DemandCustomer,
            logo: null,
            isInstanceOperator: false,
          },
          assignedRoleId: 'role-tenant',
          assignedRole: tenantRole,
          isDefaultOrg: true,
        },
        {
          organization: {
            id: 'org-mixed',
            name: 'Mixed',
            tenantType: TenantType.DemandCustomer,
            logo: null,
            isInstanceOperator: false,
          },
          assignedRoleId: 'role-mixed',
          assignedRole: mixedRole,
          isDefaultOrg: false,
        },
        {
          organization: {
            id: 'org-operator',
            name: 'Operator',
            tenantType: TenantType.DemandCustomer,
            logo: null,
            isInstanceOperator: false,
          },
          assignedRoleId: 'role-operator',
          assignedRole: operatorRole,
          isDefaultOrg: false,
        },
      ],
      rbacResolver: { resolveEffectivePermissions: vi.fn().mockResolvedValue(new Set()) },
    });

    const page = await service.listForUser('u1', { page: 1, limit: 50 });
    const byId = Object.fromEntries(page.data.map((organization) => [organization.id, organization.role]));
    expect(byId).toEqual({ 'org-tenant': 'Member', 'org-mixed': 'Hybrid', 'org-operator': 'Ops Only' });
  });
});

describe('OrganizationsService.listForUser — permission audience of each membership', () => {
  const SCOPE_CATALOG: PermissionDefinition[] = [
    { resource: 'device', action: 'read', description: '', audit: 'read-only' },
    { resource: 'member', action: 'read', description: '', audit: 'read-only' },
    { resource: 'scope-probe', action: 'read', description: '', audit: 'read-only', scope: 'operator' },
  ];
  const ROLE_ROWS: Record<string, string[]> = {
    'role-owner': ['device:read', 'member:read'],
    'role-reader': ['device:read'],
    'role-probe': ['device:read', 'scope-probe:read'],
  };
  const SESSION_START = new Date('2026-11-01T00:00:00Z');

  function resolver() {
    const prisma = {
      rolePermission: {
        findMany: vi.fn(async ({ where }: { where: { roleId: string } }) =>
          (ROLE_ROWS[where.roleId] ?? []).map((key) => {
            const [resource, action] = key.split(':');
            return { permission: { resource, action } };
          }),
        ),
      },
    };
    return new RbacResolverService(prisma as never, { permissions: SCOPE_CATALOG, systemRoles: [] });
  }

  function membership(organizationId: string, isInstanceOperator: boolean, assignedRoleId: string) {
    return {
      organization: {
        id: organizationId,
        name: organizationId,
        tenantType: TenantType.DemandCustomer,
        logo: null,
        isInstanceOperator,
      },
      assignedRoleId,
      assignedRole: { id: assignedRoleId, name: assignedRoleId, slug: assignedRoleId, rolePermissions: [] },
      isDefaultOrg: false,
    };
  }

  async function permissionsByOrganization(opts: Parameters<typeof build>[0]) {
    const { service } = build({
      rbacResolver: resolver(),
      sessionOnlyFacts: { sessionProviderId: null, sessionCreatedAt: SESSION_START },
      ...opts,
    });
    const page = await service.listForUser('u1', { page: 1, limit: 50 });
    return Object.fromEntries(page.data.map((organization) => [organization.id, [...organization.permissions].sort()]));
  }

  it('returns the operator-scope key for an owner-capable membership of the operator organization only', async () => {
    const permissions = await permissionsByOrganization({
      memberships: [membership('org-operator', true, 'role-owner'), membership('org-tenant', false, 'role-owner')],
    });

    expect(permissions).toEqual({
      'org-operator': ['device:read', 'member:read', 'scope-probe:read'],
      'org-tenant': ['device:read', 'member:read'],
    });
  });

  it('adds no operator-scope key to an operator organization membership whose role is not owner-capable', async () => {
    const permissions = await permissionsByOrganization({
      memberships: [membership('org-operator', true, 'role-reader')],
    });

    expect(permissions).toEqual({ 'org-operator': ['device:read'] });
  });

  it('returns an operator-scope key that a role holds as a row in the operator organization only', async () => {
    const permissions = await permissionsByOrganization({
      memberships: [membership('org-operator', true, 'role-probe'), membership('org-tenant', false, 'role-probe')],
    });

    expect(permissions).toEqual({
      'org-operator': ['device:read', 'scope-probe:read'],
      'org-tenant': ['device:read'],
    });
  });

  it('asks the staff policy with the session facts and the organization of each membership', async () => {
    const isStaff = vi.fn((candidate: StaffCandidate) => candidate.memberOrganizationIds.includes('org-staff'));
    const operatorAudience = new OperatorAudienceService(new DesignationOperatorPolicy(), {
      staffOrganizationId: () => 'org-staff',
      isStaff,
    });

    const permissions = await permissionsByOrganization({
      operatorAudience,
      sessionOnlyFacts: { sessionProviderId: 'org-idp', sessionCreatedAt: SESSION_START },
      onStaffHost: true,
      memberships: [membership('org-staff', false, 'role-owner'), membership('org-tenant', false, 'role-owner')],
    });

    expect(permissions).toEqual({
      'org-staff': ['device:read', 'member:read', 'scope-probe:read'],
      'org-tenant': ['device:read', 'member:read'],
    });
    const candidates = isStaff.mock.calls.map(([candidate]) => candidate);
    expect(candidates).toHaveLength(2);
    expect(candidates).toEqual(
      expect.arrayContaining(
        ['org-staff', 'org-tenant'].map((organizationId) => ({
          userId: 'u1',
          memberOrganizationIds: [organizationId],
          authType: 'session',
          sessionProviderId: 'org-idp',
          sessionCreatedAt: SESSION_START,
          onStaffHost: true,
          staffKey: false,
        })),
      ),
    );
  });

  describe('with a staff rule: a session, on the staff hostname, from the SSO provider of the staff organization', () => {
    const STAFF_ORG = 'org-staff';
    const staffRule = ssoStaffRuleFor(STAFF_ORG);
    const staffSession: SessionFacts = {
      sessionProviderId: organizationSsoProviderId(STAFF_ORG),
      sessionCreatedAt: SESSION_START,
    };
    const ownerInBoth = [membership(STAFF_ORG, false, 'role-owner'), membership('org-tenant', false, 'role-owner')];
    const WITH_THE_KEY = ['device:read', 'member:read', 'scope-probe:read'];
    const TENANT_ONLY = ['device:read', 'member:read'];

    const listWith = (opts: Parameters<typeof build>[0]) =>
      permissionsByOrganization({
        operatorAudience: new OperatorAudienceService(new DesignationOperatorPolicy(), staffRule),
        memberships: ownerInBoth,
        ...opts,
      });

    it('returns the operator-scope key for the staff organization membership of a staff session only', async () => {
      const permissions = await listWith({ sessionOnlyFacts: staffSession, onStaffHost: true });

      expect(permissions).toEqual({ [STAFF_ORG]: WITH_THE_KEY, 'org-tenant': TENANT_ONLY });
    });

    it('returns no operator-scope key to the same session facts on the customer hostname', async () => {
      const permissions = await listWith({ sessionOnlyFacts: staffSession, onStaffHost: false });

      expect(permissions).toEqual({ [STAFF_ORG]: TENANT_ONLY, 'org-tenant': TENANT_ONLY });
    });

    it.each([
      ['the SSO provider of another organization', organizationSsoProviderId('org-tenant')],
      ['no SSO provider', null],
    ])('returns no operator-scope key to a session from %s', async (_, sessionProviderId) => {
      const permissions = await listWith({
        sessionOnlyFacts: { sessionProviderId, sessionCreatedAt: SESSION_START },
        onStaffHost: true,
      });

      expect(permissions).toEqual({ [STAFF_ORG]: TENANT_ONLY, 'org-tenant': TENANT_ONLY });
    });

    it('returns no operator-scope key when the context holds no session facts', async () => {
      const permissions = await listWith({ sessionOnlyFacts: undefined, onStaffHost: true });

      expect(permissions).toEqual({ [STAFF_ORG]: TENANT_ONLY, 'org-tenant': TENANT_ONLY });
    });

    it('returns no operator-scope key to a staff session whose role in the staff organization is not owner-capable', async () => {
      const permissions = await listWith({
        sessionOnlyFacts: staffSession,
        onStaffHost: true,
        memberships: [membership(STAFF_ORG, false, 'role-reader')],
      });

      expect(permissions).toEqual({ [STAFF_ORG]: ['device:read'] });
    });

    it('returns a row-held operator-scope key to a staff session whose role is not owner-capable', async () => {
      const permissions = await listWith({
        sessionOnlyFacts: staffSession,
        onStaffHost: true,
        memberships: [membership(STAFF_ORG, false, 'role-probe')],
      });

      expect(permissions).toEqual({ [STAFF_ORG]: ['device:read', 'scope-probe:read'] });
    });

    it('reads the role of the staff organization membership only, and only on the staff hostname', async () => {
      const rbac = resolver();
      const holdsOperatorScope = vi.spyOn(rbac, 'holdsOperatorScope');
      const run = (onStaffHost: boolean) =>
        listWith({ rbacResolver: rbac, sessionOnlyFacts: staffSession, onStaffHost });

      await run(false);
      expect(holdsOperatorScope).not.toHaveBeenCalled();

      await run(true);
      expect(holdsOperatorScope.mock.calls).toEqual([['role-owner']]);
    });
  });
});

describe('OrganizationsService.create — server-side tenant-type enforcement', () => {
  it('rejects a tenant type not permitted on the instance (client cannot forge type)', async () => {
    const { service, repo } = build({ allowedTypes: [TenantType.DemandCustomer] });
    await expect(service.create({ name: 'Acme', type: 'SupplyCustomer' }, 'u1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(repo.createOrganization).not.toHaveBeenCalled();
  });
});

describe('OrganizationsService.create — duplicate name', () => {
  it('propagates the 409 and adds no membership when the name is taken', async () => {
    const { service, repo, membershipsRepo } = build({});
    repo.createOrganization.mockRejectedValue(new ConflictException('An organization with this name already exists'));

    const attempt = service.create({ name: 'Taken', type: 'DemandCustomer' }, 'u1');

    await expect(attempt).rejects.toBeInstanceOf(ConflictException);
    await expect(attempt).rejects.toThrow('An organization with this name already exists');
    expect(membershipsRepo.create).not.toHaveBeenCalled();
  });
});

describe('OrganizationsService.create — default project', () => {
  afterEach(() => vi.restoreAllMocks());

  it('mints the org default project through the shared race-safe get-or-create', async () => {
    const findOrCreateSpy = vi
      .spyOn(DeploymentProjectRecord, 'findOrCreateDefaultUnscoped')
      .mockResolvedValue({ id: 'proj-1' } as never);
    const { service } = build({});

    await service.create({ name: 'Acme', type: 'DemandCustomer' }, 'u1');

    expect(findOrCreateSpy).toHaveBeenCalledWith('org-1');
  });
});

describe('OrganizationsService.update — requirePermission gate', () => {
  it('blocks a non-privileged (Member) caller', async () => {
    const { service, repo } = build({ callerRole: Member });
    await expect(service.update({ name: 'New name' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(repo.updateOrganization).not.toHaveBeenCalled();
  });

  it('allows a privileged (Owner) caller and writes an audit line', async () => {
    const { service, repo, ctx, logger } = build({ callerRole: Owner });
    await expect(service.update({ name: 'New name' })).resolves.toBeDefined();
    expect(repo.updateOrganization).toHaveBeenCalledWith(
      'org-1',
      {
        name: 'New name',
        logo: undefined,
        email: undefined,
        country: undefined,
        metadata: undefined,
      },
      expect.anything(),
    );
    expect(ctx.buildAuditPayload).toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('actor=a@example.com'));
  });
});

describe('OrganizationsService.setActiveOrganization — session-scoped switch', () => {
  const cacheOf = (deleteImpl = vi.fn().mockResolvedValue(undefined)) => ({
    get: vi.fn(),
    set: vi.fn(),
    delete: deleteImpl,
  });

  it('rejects activating an org the user is not a member of with 404 NotFoundException and writes nothing', async () => {
    const sessionCache = cacheOf();
    const { service, repo } = build({ membership: null, sessionCache });
    await expect(service.setActiveOrganization('u1', 'org-2')).rejects.toThrow(
      new NotFoundException('Organization not found'),
    );
    expect(repo.findMembership).toHaveBeenCalledWith('u1', 'org-2');
    expect(repo.setActiveOrganizationForSession).not.toHaveBeenCalled();
    expect(sessionCache.delete).not.toHaveBeenCalled();
  });

  it('updates only the session that sent the request', async () => {
    const { service, repo } = build({ membership: { role: Owner }, sessionCache: cacheOf() });

    await expect(service.setActiveOrganization('u1', 'org-2')).resolves.toEqual({
      success: true,
      organizationId: 'org-2',
    });
    expect(repo.setActiveOrganizationForSession).toHaveBeenCalledOnce();
    expect(repo.setActiveOrganizationForSession).toHaveBeenCalledWith('sess-a', 'u1', 'org-2');
  });

  it('drops only the cache entry of the session that sent the request', async () => {
    const sessionCache = cacheOf();
    const { service } = build({ membership: { role: Owner }, sessionCache });

    await service.setActiveOrganization('u1', 'org-2');

    expect(sessionCache.delete).toHaveBeenCalledOnce();
    expect(sessionCache.delete).toHaveBeenCalledWith('tok-a');
  });

  it('answers 401 and keeps the cache when no live session row matches', async () => {
    const sessionCache = cacheOf();
    const { service } = build({ membership: { role: Owner }, sessionCache, setActiveCount: 0 });

    const error = await service.setActiveOrganization('u1', 'org-2').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect(error).toMatchObject({ status: 401 });
    expect(sessionCache.delete).not.toHaveBeenCalled();
  });

  it('answers 401 and writes nothing when the request carries no bound session', async () => {
    const sessionCache = cacheOf();
    const { service, repo } = build({ membership: { role: Owner }, sessionCache, currentSession: null });

    await expect(service.setActiveOrganization('u1', 'org-2')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(repo.setActiveOrganizationForSession).not.toHaveBeenCalled();
    expect(sessionCache.delete).not.toHaveBeenCalled();
  });

  it('logs and still succeeds when the session-cache delete fails (DB is the source of truth)', async () => {
    const sessionCache = cacheOf(vi.fn().mockRejectedValue(new Error('redis down')));
    const { service, logger } = build({ membership: { role: Owner }, sessionCache });

    await expect(service.setActiveOrganization('u1', 'org-1')).resolves.toEqual({
      success: true,
      organizationId: 'org-1',
    });
    expect(sessionCache.delete).toHaveBeenCalledWith('tok-a');
    expect(logger.warn).toHaveBeenCalledOnce();
  });
});

describe('OrganizationsService.listForOperator — operator audience and admin.organizations:read', () => {
  const SUPPLY_ORGANIZATIONS = [
    { id: 'org-supply', name: 'Supply', devicesAsSupplier: [{ id: 'device-1' }] },
    { id: 'org-supply-empty', name: 'Supply empty', devicesAsSupplier: [] },
  ];

  it('refuses a caller outside the operator audience before it checks a permission or reads a row', async () => {
    const { service, repo, ctx } = build({ isOperatorAudience: false });

    await expect(service.listForOperator('all')).rejects.toThrow(new ForbiddenException('Operator access required'));
    expect(ctx.requirePermission).not.toHaveBeenCalled();
    expect(repo.findAllActiveOrganizations).not.toHaveBeenCalled();
    expect(repo.findSupplyOrganizationsWithDeviceCount).not.toHaveBeenCalled();
  });

  it('refuses an operator-audience caller that does not hold admin.organizations:read and reads no row', async () => {
    const { service, repo, ctx } = build({ isOperatorAudience: true, callerRole: Member });

    await expect(service.listForOperator('all')).rejects.toThrow(ForbiddenException);
    expect(ctx.requirePermission).toHaveBeenCalledExactlyOnceWith('admin.organizations', 'read');
    expect(repo.findAllActiveOrganizations).not.toHaveBeenCalled();
    expect(repo.findSupplyOrganizationsWithDeviceCount).not.toHaveBeenCalled();
  });

  it('lists every live organization for type all and when no type is given', async () => {
    const { service, ctx } = build({ isOperatorAudience: true });

    await expect(service.listForOperator('all')).resolves.toEqual(ALL_ORGANIZATIONS);
    await expect(service.listForOperator()).resolves.toEqual(ALL_ORGANIZATIONS);
    expect(ctx.requirePermission).toHaveBeenCalledWith('admin.organizations', 'read');
  });

  it('lists each supply organization as id and name for type supply', async () => {
    const { service } = build({ isOperatorAudience: true, supplyOrganizations: SUPPLY_ORGANIZATIONS });

    await expect(service.listForOperator('supply')).resolves.toEqual([
      { id: 'org-supply', name: 'Supply' },
      { id: 'org-supply-empty', name: 'Supply empty' },
    ]);
  });

  it('lists only the supply organizations that supply a device for type supplyWithDevices', async () => {
    const { service } = build({ isOperatorAudience: true, supplyOrganizations: SUPPLY_ORGANIZATIONS });

    await expect(service.listForOperator('supplyWithDevices')).resolves.toEqual([{ id: 'org-supply', name: 'Supply' }]);
  });
});

describe('OrganizationsService.listContacts', () => {
  it('returns contacts for the current organization', async () => {
    const { service, prisma } = build({});
    const contact = {
      id: '3f1c0c2e-7b1a-4e0a-9c1d-2a3b4c5d6e7f',
      name: 'Jo',
      title: null,
      email: 'jo@acme.test',
      phone: null,
    };
    prisma.contact.findMany.mockResolvedValue([contact]);

    await expect(service.listContacts()).resolves.toEqual({ contacts: [contact] });
    expect(prisma.contact.findMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', deletedAt: null },
      select: { id: true, name: true, title: true, email: true, phone: true },
      orderBy: { name: 'asc' },
    });
  });

  it('rejects a caller without organization read', async () => {
    const { service, prisma } = build({ callerRole: Member });

    await expect(service.listContacts()).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.contact.findMany).not.toHaveBeenCalled();
  });
});
