import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { Test } from '@nestjs/testing';
import { RbacResolverService } from '@repo/auth/rbac';
import { OrganizationMembershipRole } from '@repo/database';
import { randomUUID } from 'crypto';
import { OperatorAudienceService } from 'src/common/authz/operator-audience';
import { DesignationOperatorPolicy } from 'src/common/authz/operator-policy';
import { NoStaffPolicy } from 'src/common/authz/staff-policy';
import { ContextService } from 'src/common/context/context.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';
import { AuthRepository } from '../auth.repo';
import { AuthType, IdentityContext } from '../identity-context';
import { UnifiedIdentityGuard } from '../unified-identity.guard';

const ORG_ID = randomUUID();
const USER_ID = randomUUID();

async function makeGuard() {
  const now = new Date();
  const member = {
    id: randomUUID(),
    userId: USER_ID,
    organizationId: ORG_ID,
    role: OrganizationMembershipRole.Member,
    assignedRoleId: 'role-member',
    createdAt: now,
    updatedAt: now,
    user: { id: USER_ID, name: 'Alice', email: 'alice@example.com', banned: false, banExpires: null },
    organization: {
      id: ORG_ID,
      name: 'Example Org',
      slug: 'example-org',
      logo: null,
      metadata: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
      members: [],
    },
  };

  const requiredProvider = {
    id: 'sso-1',
    providerId: ORG_ID,
    domain: 'example.com',
    organizationId: ORG_ID,
    enabled: true,
    required: true,
  };

  const authClient = {
    handler: vi.fn(),
    api: {
      verifyApiKey: vi.fn().mockResolvedValue({
        valid: true,
        error: null,
        key: {
          id: randomUUID(),
          key: 'brk_test_key',
          referenceId: USER_ID,
          name: 'Test Key',
          enabled: true,
          permissions: null,
          metadata: { organizationId: ORG_ID },
        },
      }),
      getSession: vi.fn(),
    },
  };

  const prisma = {
    user: { findUnique: vi.fn() },
    apiKey: { findUnique: vi.fn().mockResolvedValue({ organizationId: ORG_ID, permissions: null, enabled: true }) },
    ssoProvider: {
      findUnique: vi.fn().mockResolvedValue(requiredProvider),
      findMany: vi.fn().mockResolvedValue([requiredProvider]),
    },
    member: { findUnique: vi.fn() },
  };

  const repo = { findOrganizationMember: vi.fn().mockResolvedValue(member) };
  const rbacResolver = { resolveEffectivePermissions: vi.fn().mockResolvedValue(new Set(['device:read'])) };
  const reflector = { getAllAndOverride: vi.fn().mockReturnValue(false) };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() };

  const identities: IdentityContext[] = [];
  const contextService = {
    set identity(value: IdentityContext) {
      identities.push(value);
    },
  };

  const moduleRef = await Test.createTestingModule({
    providers: [
      UnifiedIdentityGuard,
      { provide: 'AUTH_CLIENT', useValue: authClient },
      { provide: AuthRepository, useValue: repo },
      { provide: PrismaClient, useValue: prisma },
      { provide: Reflector, useValue: reflector },
      { provide: ContextService, useValue: contextService },
      { provide: RbacResolverService, useValue: rbacResolver },
      {
        provide: OperatorAudienceService,
        useValue: new OperatorAudienceService(new DesignationOperatorPolicy(), new NoStaffPolicy()),
      },
      { provide: ConfigService, useValue: { get: vi.fn() } },
      { provide: `LoggerService${UnifiedIdentityGuard.name}`, useValue: logger },
    ],
  }).compile();

  return { guard: moduleRef.get(UnifiedIdentityGuard), authClient, prisma, identities };
}

function makeContext(headers: Record<string, string>) {
  return new ExecutionContextHost([{ headers }]);
}

describe('api-key auth under sso required-mode', () => {
  it('resolves AuthType.ApiKey for an owner whose email domain matches a required provider', async () => {
    const { guard, identities } = await makeGuard();

    const result = await guard.canActivate(makeContext({ 'x-api-key': 'brk_test_key' }));

    expect(result).toBe(true);
    expect(identities).toHaveLength(1);
    expect(identities[0].authType).toBe(AuthType.ApiKey);
    expect(identities[0].organizationId).toBe(ORG_ID);
  });

  it('never consults the required-mode gate or the better-auth sign-in surface', async () => {
    const { guard, authClient, prisma } = await makeGuard();

    await guard.canActivate(makeContext({ 'x-api-key': 'brk_test_key' }));

    expect(authClient.api.verifyApiKey).toHaveBeenCalledTimes(1);
    expect(authClient.api.getSession).not.toHaveBeenCalled();
    expect(authClient.handler).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.findMany).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.findUnique).not.toHaveBeenCalled();
    expect(prisma.member.findUnique).not.toHaveBeenCalled();
  });

  it('takes the api-key path even when a session cookie is also present', async () => {
    const { guard, authClient, identities } = await makeGuard();

    await guard.canActivate(
      makeContext({ 'x-api-key': 'brk_test_key', cookie: 'better-auth.session_token=abc' }),
    );

    expect(identities[0].authType).toBe(AuthType.ApiKey);
    expect(authClient.api.getSession).not.toHaveBeenCalled();
  });
});
