import { UnauthorizedException } from '@nestjs/common';
import type { Session } from '@repo/auth';
import { RbacResolverService } from '@repo/auth/rbac';

import { type OperatorAudienceService, sessionAudienceFacts, sessionFactsOf } from '../common/authz/operator-audience';
import { AuthRepository } from './auth.repo';
import { AuthType, type BaseIdentityContext, type SessionContext } from './identity-context';
import {
  assertOrganizationNotDeleted,
  assertOrganizationNotSuspended,
  assertStrictSsoSession,
  assertUserNotBanned,
} from './identity-guards';

export type SessionIdentityDeps = {
  repo: Pick<AuthRepository, 'findOrganizationMember' | 'findStrictSsoGate'>;
  rbacResolver: Pick<RbacResolverService, 'resolveEffectivePermissions' | 'holdsOperatorScope'>;
  operatorAudience: Pick<
    OperatorAudienceService,
    'isOperatorAudience' | 'pinnedStaffOrganizationId' | 'staffRoleQualifies'
  >;
  logger: { error(message: string): void };
  /** Logs a refusal that clients cause in normal use, which a deployment can silence. */
  logExpectedError(message: string): void;
};

/** A session with no stamp predates the column, so it is a session of the customer hostname. */
export function sessionHostMatches(
  session: { session: { staffHost?: boolean | null } },
  onStaffHost: boolean,
): boolean {
  return (session.session.staffHost === true) === (onStaffHost === true);
}

export async function buildSessionIdentityContext(
  session: Session,
  deps: SessionIdentityDeps,
  { onStaffHost }: { onStaffHost: boolean },
): Promise<BaseIdentityContext & SessionContext> {
  const activeOrganizationId = session.session.activeOrganizationId ?? undefined;
  const userId = session.user.id;

  if (!userId) {
    deps.logExpectedError('Session is missing a user ID');
    throw new UnauthorizedException();
  }

  const member = await findSessionMember(userId, activeOrganizationId, deps, onStaffHost);
  if (!member) {
    deps.logger.error('Unable to find a matching member record for provided user and organization ID');
    throw new UnauthorizedException();
  }
  // the gate of the organization that the request acts as: the staff pin can move it off the active one
  const strictSsoGate = await deps.repo.findStrictSsoGate(member.organizationId);

  assertOrganizationNotDeleted(member.organization);
  assertOrganizationNotSuspended(member.organization);
  assertUserNotBanned(member.user);
  assertStrictSsoSession(strictSsoGate, { userId, ...sessionFactsOf(session.session) });

  const staffRoleQualifies = await deps.operatorAudience.staffRoleQualifies(
    deps.rbacResolver,
    member.organizationId,
    member.assignedRoleId,
    onStaffHost,
  );
  const operatorAudience = deps.operatorAudience.isOperatorAudience(
    sessionAudienceFacts(member.organization, userId, sessionFactsOf(session.session), {
      onStaffHost,
      staffRoleQualifies,
    }),
  );
  const permissions = await deps.rbacResolver.resolveEffectivePermissions(member.assignedRoleId, {
    operatorAudience,
  });

  return {
    authType: AuthType.Session,
    organizationId: member.organizationId,
    organization: member.organization,
    role: member.role,
    assignedRoleId: member.assignedRoleId,
    permissions,
    resolvesOperatorScope: operatorAudience,
    session,
    staffRoleQualifies,
  };
}

// on the staff hostname a member of the staff organization acts as that organization: the role
// and the staff decision must not follow the active organization, which each hostname can switch
async function findSessionMember(
  userId: string,
  activeOrganizationId: string | undefined,
  deps: SessionIdentityDeps,
  onStaffHost: boolean,
): ReturnType<AuthRepository['findOrganizationMember']> {
  const staffOrganizationId = deps.operatorAudience.pinnedStaffOrganizationId(onStaffHost);
  if (staffOrganizationId !== null && staffOrganizationId !== activeOrganizationId) {
    const staffMember = await deps.repo.findOrganizationMember(userId, staffOrganizationId);
    if (staffMember) return staffMember;
  }
  if (!activeOrganizationId) {
    deps.logExpectedError('Session is missing an active organization ID');
    throw new UnauthorizedException();
  }
  return deps.repo.findOrganizationMember(userId, activeOrganizationId);
}
