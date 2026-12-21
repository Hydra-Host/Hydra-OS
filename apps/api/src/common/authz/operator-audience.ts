import { Inject, Injectable } from '@nestjs/common';
import type { Session } from '@repo/auth';
import type { RbacResolverService } from '@repo/auth/rbac';

import { OPERATOR_POLICY, type OperatorCandidateOrg, type OperatorPolicy } from './operator-policy';
import { STAFF_POLICY, type StaffCandidate, type StaffPolicy } from './staff-policy';

export type SessionFacts = Pick<StaffCandidate, 'sessionProviderId' | 'sessionCreatedAt'>;

export const NO_SESSION_FACTS: Readonly<SessionFacts> = Object.freeze({
  sessionProviderId: null,
  sessionCreatedAt: null,
});

export function sessionFactsOf(session: Pick<Session['session'], 'createdAt' | 'ssoProviderId'>): SessionFacts {
  return { sessionProviderId: session.ssoProviderId ?? null, sessionCreatedAt: session.createdAt };
}

export interface AudienceFacts extends Pick<StaffCandidate, 'userId' | 'authType' | 'onStaffHost'>, SessionFacts {
  organization: OperatorCandidateOrg & { id: string };
  /** Whether the role of the member in the staff organization holds an operator-scope key or is owner-capable. Staff needs it on top of the staff policy. */
  staffRoleQualifies: boolean;
}

/** The facts of a session of the user that acts as the organization. */
export function sessionAudienceFacts(
  organization: AudienceFacts['organization'],
  userId: string,
  session: SessionFacts,
  { onStaffHost, staffRoleQualifies }: Pick<AudienceFacts, 'onStaffHost' | 'staffRoleQualifies'>,
): AudienceFacts {
  return { organization, userId, authType: 'session', ...session, onStaffHost, staffRoleQualifies };
}

/** The facts of a request with an API key of the user in the organization. A key has no session. */
export function apiKeyAudienceFacts(
  organization: AudienceFacts['organization'],
  userId: string,
  onStaffHost: boolean,
): AudienceFacts {
  return { organization, userId, authType: 'api-key', ...NO_SESSION_FACTS, onStaffHost, staffRoleQualifies: false };
}

export function staffCandidateFrom(facts: AudienceFacts): StaffCandidate {
  // the hub has no source yet for the member list or the staff key, so each is closed
  return {
    userId: facts.userId,
    memberOrganizationIds: [facts.organization.id],
    authType: facts.authType,
    sessionProviderId: facts.sessionProviderId,
    sessionCreatedAt: facts.sessionCreatedAt,
    onStaffHost: facts.onStaffHost,
    staffKey: false,
  };
}

/** The staff policy decides who is a candidate. A member whose role holds no operator-scope key is never staff, so a keyless staff-organization role is a tenant role on the staff hostname. */
export function isStaffFor(staffPolicy: StaffPolicy, facts: AudienceFacts): boolean {
  return staffPolicy.isStaff(staffCandidateFrom(facts)) && facts.staffRoleQualifies;
}

export function isOperatorAudienceFor(
  operatorPolicy: OperatorPolicy,
  staffPolicy: StaffPolicy,
  facts: AudienceFacts,
): boolean {
  return operatorPolicy.isInstanceOperator(facts.organization) || isStaffFor(staffPolicy, facts);
}

/** The stored marker of a key. */
export type OperatorScopeGrant = boolean;

function isStaffOrganizationKey(staffPolicy: StaffPolicy, facts: AudienceFacts, granted: OperatorScopeGrant): boolean {
  if (facts.authType !== 'api-key') return false;
  // a member can make a key from a session that is not staff, so the organization alone is not enough
  if (!granted) return false;
  const staffOrganizationId = staffPolicy.staffOrganizationId();
  // fail closed: with no staff organization, null or empty, no key matches
  return staffOrganizationId !== null && staffOrganizationId !== '' && facts.organization.id === staffOrganizationId;
}

/** Whether the role of the caller resolves with operator-scope keys. A key of the staff organization does when the operator audience granted it, and it stays outside the operator audience. */
export function resolvesOperatorScopeFor(
  operatorPolicy: OperatorPolicy,
  staffPolicy: StaffPolicy,
  facts: AudienceFacts,
  operatorScopeGranted: OperatorScopeGrant,
): boolean {
  return (
    isOperatorAudienceFor(operatorPolicy, staffPolicy, facts) ||
    isStaffOrganizationKey(staffPolicy, facts, operatorScopeGranted)
  );
}

/** The organization that a session request of one of its members acts as, whatever its active organization is. */
export function pinnedStaffOrganizationId(staffPolicy: StaffPolicy, onStaffHost: boolean): string | null {
  return onStaffHost ? staffPolicy.staffOrganizationId() : null;
}

@Injectable()
export class OperatorAudienceService {
  constructor(
    @Inject(OPERATOR_POLICY) private readonly operatorPolicy: OperatorPolicy,
    @Inject(STAFF_POLICY) private readonly staffPolicy: StaffPolicy,
  ) {}

  isStaff(facts: AudienceFacts): boolean {
    return isStaffFor(this.staffPolicy, facts);
  }

  isOperatorAudience(facts: AudienceFacts): boolean {
    return isOperatorAudienceFor(this.operatorPolicy, this.staffPolicy, facts);
  }

  resolvesOperatorScope(facts: AudienceFacts, operatorScopeGranted: OperatorScopeGrant): boolean {
    return resolvesOperatorScopeFor(this.operatorPolicy, this.staffPolicy, facts, operatorScopeGranted);
  }

  pinnedStaffOrganizationId(onStaffHost: boolean): string | null {
    return pinnedStaffOrganizationId(this.staffPolicy, onStaffHost);
  }

  /** Reads the role only for the staff organization on the staff hostname, the one place staff can arise, so other requests pay no query. */
  async staffRoleQualifies(
    rbacResolver: Pick<RbacResolverService, 'holdsOperatorScope'>,
    organizationId: string,
    assignedRoleId: string,
    onStaffHost: boolean,
  ): Promise<boolean> {
    if (this.pinnedStaffOrganizationId(onStaffHost) !== organizationId) return false;
    return rbacResolver.holdsOperatorScope(assignedRoleId);
  }
}
