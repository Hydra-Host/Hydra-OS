import { OrganizationMembershipRole } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PrismaClient } from '../../../prisma/prisma.client';
import { OPERATOR_POLICY, type OperatorPolicy } from '../../authz/operator-policy';
import { seedBypassUser } from '../seed-bypass-user';

const roleIds = {
  owner: 'role-owner',
  admin: 'role-admin',
  member: 'role-member',
};

function makeApp(options?: {
  existingUsers?: boolean;
  missingRole?: keyof typeof roleIds;
  operatorPolicy?: OperatorPolicy;
}) {
  const signUpEmail = options?.existingUsers
    ? vi.fn().mockRejectedValue(new Error('USER_ALREADY_EXISTS'))
    : vi.fn().mockResolvedValue({});
  const memberUpsert = vi.fn().mockResolvedValue({});
  const users = new Map([
    ['hydraos@hydraos.local', { id: 'user-owner' }],
    ['hydraos-1@hydraos.local', { id: 'user-member' }],
    ['hydraos-2@hydraos.local', { id: 'user-admin' }],
    ['demand@hydraos.local', { id: 'user-demand' }],
    ['supply@hydraos.local', { id: 'user-supply' }],
  ]);
  const prisma = {
    organization: {
      updateMany: vi.fn(),
      upsert: vi.fn().mockResolvedValue({}),
    },
    organizationMemberRole: {
      findMany: vi.fn(({ where }: { where: { slug: keyof typeof roleIds } }) =>
        Promise.resolve(where.slug === options?.missingRole ? [] : [{ id: roleIds[where.slug] }]),
      ),
    },
    user: {
      findUnique: vi.fn(({ where }: { where: { email: string } }) => Promise.resolve(users.get(where.email) ?? null)),
      update: vi.fn().mockResolvedValue({}),
    },
    member: { upsert: memberUpsert },
    account: { updateMany: vi.fn() },
  };
  const auth = { api: { signUpEmail } };
  const operatorPolicy: OperatorPolicy = options?.operatorPolicy ?? {
    isInstanceOperator: (org) => org.isInstanceOperator,
  };
  const get = vi.fn((token) => (token === PrismaClient ? prisma : token === OPERATOR_POLICY ? operatorPolicy : auth));
  return { app: { get } as never, get, signUpEmail, memberUpsert, prisma };
}

function bossMembershipCalls(memberUpsert: ReturnType<typeof vi.fn>) {
  return memberUpsert.mock.calls
    .map(([call]) => call)
    .filter((call) => call.create.organizationId === '00000000-0000-0000-0000-000000000000');
}

function expectBossOrgIsInstanceOperator(prisma: ReturnType<typeof makeApp>['prisma']) {
  expect(prisma.organization.updateMany).toHaveBeenCalledWith({
    where: { isInstanceOperator: true, id: { not: '00000000-0000-0000-0000-000000000000' } },
    data: { isInstanceOperator: false },
  });
  expect(prisma.organization.upsert).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { id: '00000000-0000-0000-0000-000000000000' },
      update: { isInstanceOperator: true, name: 'Hydra OS Org' },
    }),
  );
}

function orgUpsertNames(orgUpsert: ReturnType<typeof vi.fn>) {
  return orgUpsert.mock.calls.map(([call]) => [call.where.id, call.update.name]);
}

describe('seedBypassUser local BoSS identities', () => {
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('HH_ENV', 'dev');
    vi.stubEnv('AUTH_BYPASS_ENABLED', 'true');
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('creates Owner, Member, and Admin users in the all-zero BoSS organization', async () => {
    const { app, signUpEmail, memberUpsert } = makeApp();
    await seedBypassUser(app, { authClientToken: 'AUTH_CLIENT' });

    expect(signUpEmail).toHaveBeenCalledWith({
      body: expect.objectContaining({ email: 'hydraos@hydraos.local', name: 'hydraos' }),
    });
    expect(signUpEmail).toHaveBeenCalledWith({
      body: expect.objectContaining({ email: 'hydraos-1@hydraos.local', name: 'hydraos-1' }),
    });
    expect(signUpEmail).toHaveBeenCalledWith({
      body: expect.objectContaining({ email: 'hydraos-2@hydraos.local', name: 'hydraos-2' }),
    });

    const memberships = bossMembershipCalls(memberUpsert);
    expect(memberships.map(({ create }) => [create.userId, create.role, create.assignedRoleId])).toEqual([
      ['user-owner', OrganizationMembershipRole.Owner, roleIds.owner],
      ['user-member', OrganizationMembershipRole.Member, roleIds.member],
      ['user-admin', OrganizationMembershipRole.Admin, roleIds.admin],
    ]);
  });

  it('preserves the primary user assigned role while reconciling Member/Admin users', async () => {
    const { app, memberUpsert } = makeApp({ existingUsers: true });
    await seedBypassUser(app, { authClientToken: 'AUTH_CLIENT' });
    await seedBypassUser(app, { authClientToken: 'AUTH_CLIENT' });

    const memberships = bossMembershipCalls(memberUpsert);
    expect(memberships).toHaveLength(6);
    for (const call of memberships) {
      if (call.create.userId === 'user-owner') {
        expect(call.update).toEqual({
          role: OrganizationMembershipRole.Owner,
          deletedAt: null,
        });
      } else {
        expect(call.update).toEqual({
          role: call.create.role,
          assignedRoleId: call.create.assignedRoleId,
          deletedAt: null,
        });
      }
    }
  });

  it('renames an organization another bootstrap already created, so the seeded names win', async () => {
    const { app, prisma } = makeApp();
    await seedBypassUser(app, { authClientToken: 'AUTH_CLIENT' });

    expect(orgUpsertNames(prisma.organization.upsert)).toEqual([
      ['00000000-0000-0000-0000-000000000000', 'Hydra OS Org'],
      ['00000000-0000-0000-0000-000000000001', 'Demand Org'],
      ['00000000-0000-0000-0000-000000000002', 'Supply Org'],
      ['00000000-0000-0000-0000-000000000003', 'SSO Org'],
      ['00000000-0000-0000-0000-000000000004', 'SSO Required Org'],
    ]);
  });

  it('fails loudly when a required seeded system role is missing', async () => {
    const { app, memberUpsert } = makeApp({ missingRole: 'admin' });
    await expect(seedBypassUser(app, { authClientToken: 'AUTH_CLIENT' })).rejects.toThrow(
      /Required active system role "admin"/,
    );
    expect(bossMembershipCalls(memberUpsert).some(({ create }) => create.userId === 'user-admin')).toBe(false);
  });

  it('seeds the BoSS org as instance operator when the bound operator policy accepts the designation', async () => {
    const { app, prisma } = makeApp();
    await seedBypassUser(app, { authClientToken: 'AUTH_CLIENT' });
    expectBossOrgIsInstanceOperator(prisma);
  });

  it('seeds the BoSS org without the operator flag when the bound operator policy denies it', async () => {
    const { app, prisma } = makeApp({ operatorPolicy: { isInstanceOperator: () => false } });
    await seedBypassUser(app, { authClientToken: 'AUTH_CLIENT' });
    expect(prisma.organization.updateMany).not.toHaveBeenCalled();
    expect(prisma.organization.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: '00000000-0000-0000-0000-000000000000' },
        update: { isInstanceOperator: false, name: 'Hydra OS Org' },
      }),
    );
  });

  it('does nothing when the local auth-bypass policy is disabled', async () => {
    vi.stubEnv('AUTH_BYPASS_ENABLED', '');
    const { app, get } = makeApp();
    await seedBypassUser(app, { authClientToken: 'AUTH_CLIENT' });
    expect(get).not.toHaveBeenCalled();
  });
});
