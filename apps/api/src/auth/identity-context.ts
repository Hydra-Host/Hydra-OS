import { UnauthorizedException } from '@nestjs/common';
import { Session } from '@repo/auth';
import { Member, Organization, OrganizationMembershipRole, User } from '@repo/database';

export enum AuthType {
  Session = 'session',
  ApiKey = 'api-key',
}

export interface BaseIdentityContext {
  role: OrganizationMembershipRole;
  assignedRoleId: string;
  permissions: ReadonlySet<string>;
  /** Whether `permissions` resolved with operator-scope keys. The `operator` route audience reads it. */
  resolvesOperatorScope: boolean;
  organizationId: string;
  organization: Organization & { members: Member[] };
}

export interface SessionContext {
  authType: AuthType.Session;
  session: Session;
  /** Whether the role of the member qualifies for staff: it holds an operator-scope key or is owner-capable. */
  staffRoleQualifies: boolean;
}

export interface ApiKeyPayload {
  id: string;
  name?: string | null;
  referenceId: string;
  organizationId: string;
}

export interface ApiKeyContext {
  authType: AuthType.ApiKey;
  apiKey: ApiKeyPayload;
  user: User;
}

export type IdentityContext = (BaseIdentityContext & SessionContext) | (BaseIdentityContext & ApiKeyContext);

export const isSessionIdentity = (
  identity: IdentityContext | undefined,
): identity is Extract<IdentityContext, { authType: AuthType.Session }> => identity?.authType === AuthType.Session;

/** The user behind an identity; exhaustive over AuthType, so a new member fails to compile here. */
export function actorUserId(identity: IdentityContext): string {
  switch (identity.authType) {
    case AuthType.Session:
      return identity.session.user.id;
    case AuthType.ApiKey:
      return identity.user.id;
    default: {
      const unknownIdentity: never = identity;
      throw new UnauthorizedException(
        `Invalid identity context type: ${String((unknownIdentity as IdentityContext).authType)}`,
      );
    }
  }
}
