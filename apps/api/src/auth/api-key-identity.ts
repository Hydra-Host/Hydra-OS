import { UnauthorizedException } from '@nestjs/common';
import { resolveEffectiveApiKeyPermissions } from '@repo/auth';
import { RbacResolverService } from '@repo/auth/rbac';

import {
  apiKeyAudienceFacts,
  type AudienceFacts,
  type OperatorAudienceService,
} from '../common/authz/operator-audience';
import { PrismaClient } from '../prisma/prisma.client';
import { AuthRepository } from './auth.repo';
import { AuthType, type ApiKeyContext, type BaseIdentityContext } from './identity-context';
import { assertOrganizationNotDeleted, assertOrganizationNotSuspended, assertUserNotBanned } from './identity-guards';

type IdentityLogger = {
  error(message: string): void;
  warn(message: string): void;
};

export async function buildApiKeyIdentityContext(
  key: { id: string; referenceId: string; name?: string | null },
  deps: {
    prisma: Pick<PrismaClient, 'apiKey'>;
    repo: Pick<AuthRepository, 'findOrganizationMember'>;
    rbacResolver: Pick<RbacResolverService, 'resolveEffectivePermissions'>;
    operatorAudience: Pick<OperatorAudienceService, 'resolvesOperatorScope'>;
    logger: IdentityLogger;
  },
  facts: Pick<AudienceFacts, 'onStaffHost'>,
): Promise<BaseIdentityContext & ApiKeyContext> {
  const keyRecord = await deps.prisma.apiKey.findUnique({
    where: { id: key.id },
    select: { organizationId: true, permissions: true, operatorScopeGranted: true, enabled: true, expiresAt: true },
  });
  if (!keyRecord) {
    deps.logger.warn('API key not found');
    throw new UnauthorizedException();
  }
  if (!keyRecord.organizationId) {
    deps.logger.error('API key has no server-assigned organization');
    throw new UnauthorizedException();
  }
  if (!keyRecord.enabled) {
    deps.logger.error('API key is disabled');
    throw new UnauthorizedException();
  }
  if (keyRecord.expiresAt && keyRecord.expiresAt.getTime() <= Date.now()) {
    deps.logger.warn('API key is expired');
    throw new UnauthorizedException();
  }
  const organizationId = keyRecord.organizationId;

  const member = await deps.repo.findOrganizationMember(key.referenceId, organizationId);
  if (!member) {
    deps.logger.error('API key owner is no longer assigned to the organization');
    throw new UnauthorizedException();
  }

  assertOrganizationNotDeleted(member.organization);
  assertOrganizationNotSuspended(member.organization);
  assertUserNotBanned(member.user);

  const keyHasOperatorScope = deps.operatorAudience.resolvesOperatorScope(
    apiKeyAudienceFacts(member.organization, member.user.id, facts.onStaffHost),
    keyRecord.operatorScopeGranted,
  );
  const permissionResolution = resolveEffectiveApiKeyPermissions(
    keyRecord.permissions,
    await deps.rbacResolver.resolveEffectivePermissions(member.assignedRoleId, {
      operatorAudience: keyHasOperatorScope,
    }),
  );
  if (permissionResolution.malformed) {
    deps.logger.warn('API key has malformed permission scope');
  }

  return {
    authType: AuthType.ApiKey,
    organizationId,
    organization: member.organization,
    role: member.role,
    assignedRoleId: member.assignedRoleId,
    permissions: permissionResolution.permissions,
    resolvesOperatorScope: keyHasOperatorScope,
    apiKey: { id: key.id, referenceId: key.referenceId, name: key.name, organizationId },
    user: member.user,
  };
}
