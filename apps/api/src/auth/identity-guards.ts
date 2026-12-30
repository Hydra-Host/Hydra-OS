import { HttpException, HttpStatus } from '@nestjs/common';
import { SSO_SESSION_REQUIRED_ERROR } from '@repo/api-client';
import { isBreakGlassAccount } from '@repo/sso';

export const SSO_SESSION_REQUIRED_MESSAGE = 'This organization requires sign-in through its SSO provider';

export interface StrictSsoGate {
  providerId: string;
  breakGlassUserId: string | null;
  sessionsValidFrom: Date;
}

export function assertOrganizationNotDeleted(organization: { deletedAt: Date | null }): void {
  if (!organization.deletedAt) return;
  throw new HttpException('This organization has been deleted.', HttpStatus.FORBIDDEN);
}

export function assertOrganizationNotSuspended(organization: { suspendedAt: Date | null }): void {
  if (!organization.suspendedAt) return;
  throw new HttpException('This organization is suspended, please contact support.', HttpStatus.FORBIDDEN);
}

export function isUserBanned(user: { banned: boolean; banExpires: Date | null }, now: Date = new Date()): boolean {
  if (!user.banned) return false;
  return !user.banExpires || user.banExpires > now;
}

export function assertUserNotBanned(user: { banned: boolean; banExpires: Date | null }): void {
  if (!isUserBanned(user)) return;
  throw new HttpException('There is an issue with your account, please contact support.', HttpStatus.FORBIDDEN);
}

// the provider id is the same after an issuer change and after a delete and recreate, so the stamp needs a time bound
function isSessionOfProvider(
  gate: StrictSsoGate,
  session: { sessionProviderId: string | null; sessionCreatedAt: Date | null },
): boolean {
  if (session.sessionProviderId !== gate.providerId) return false;
  return session.sessionCreatedAt !== null && session.sessionCreatedAt >= gate.sessionsValidFrom;
}

export function assertStrictSsoSession(
  gate: StrictSsoGate | null,
  session: { userId: string; sessionProviderId: string | null; sessionCreatedAt: Date | null },
): void {
  if (!gate) return;
  if (isSessionOfProvider(gate, session)) return;
  if (isBreakGlassAccount(gate, session.userId)) return;
  throw new HttpException(
    { statusCode: HttpStatus.FORBIDDEN, message: SSO_SESSION_REQUIRED_MESSAGE, error: SSO_SESSION_REQUIRED_ERROR },
    HttpStatus.FORBIDDEN,
  );
}
