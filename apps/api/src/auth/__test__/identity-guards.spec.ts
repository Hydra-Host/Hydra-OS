import { HttpException, HttpStatus } from '@nestjs/common';
import { SSO_SESSION_REQUIRED_ERROR } from '@repo/api-client';
import { describe, expect, it } from 'vitest';
import {
  assertOrganizationNotDeleted,
  assertOrganizationNotSuspended,
  assertStrictSsoSession,
  assertUserNotBanned,
  isUserBanned,
  SSO_SESSION_REQUIRED_MESSAGE,
} from '../identity-guards';

const HOUR_MS = 60 * 60 * 1000;
const past = () => new Date(Date.now() - HOUR_MS);
const future = () => new Date(Date.now() + HOUR_MS);

function sessionHookDeniesBan(user: { banned: boolean; banExpires: Date | null }): boolean {
  return Boolean(user.banned && (!user.banExpires || user.banExpires > new Date()));
}

function guardDeniesBan(user: { banned: boolean; banExpires: Date | null }): boolean {
  try {
    assertUserNotBanned(user);
    return false;
  } catch {
    return true;
  }
}

describe('assertUserNotBanned', () => {
  it('allows a user who is not banned', () => {
    expect(() => assertUserNotBanned({ banned: false, banExpires: null })).not.toThrow();
  });

  it('denies a banned user with no expiry (permanent ban)', () => {
    expect(() => assertUserNotBanned({ banned: true, banExpires: null })).toThrow(HttpException);
    try {
      assertUserNotBanned({ banned: true, banExpires: null });
    } catch (error) {
      expect((error as HttpException).getStatus()).toBe(HttpStatus.FORBIDDEN);
    }
  });

  it('allows a banned user whose ban has expired (lazy lift)', () => {
    expect(() => assertUserNotBanned({ banned: true, banExpires: past() })).not.toThrow();
  });

  it('denies a banned user whose ban expires in the future', () => {
    expect(() => assertUserNotBanned({ banned: true, banExpires: future() })).toThrow(HttpException);
  });
});

describe('isUserBanned', () => {
  const now = new Date('2026-11-16T15:00:00.000Z');

  it.each([
    ['not banned', { banned: false, banExpires: null }, false],
    ['banned with no expiry', { banned: true, banExpires: null }, true],
    ['banned until later', { banned: true, banExpires: new Date(now.getTime() + 1) }, true],
    ['banned until this instant', { banned: true, banExpires: now }, false],
    ['banned until earlier', { banned: true, banExpires: new Date(now.getTime() - 1) }, false],
  ] satisfies [string, { banned: boolean; banExpires: Date | null }, boolean][])(
    'reads a user who is %s against the given time',
    (_name, user, banned) => {
      expect(isUserBanned(user, now)).toBe(banned);
    },
  );
});

describe('assertOrganizationNotSuspended', () => {
  it('allows an organization that is not suspended', () => {
    expect(() => assertOrganizationNotSuspended({ suspendedAt: null })).not.toThrow();
  });

  it('denies a suspended organization with 403 and the suspension message', () => {
    const thrown = () => assertOrganizationNotSuspended({ suspendedAt: new Date() });
    expect(thrown).toThrow(HttpException);
    expect(thrown).toThrow('This organization is suspended, please contact support.');
    try {
      thrown();
    } catch (error) {
      expect(error).toMatchObject({ status: HttpStatus.FORBIDDEN });
    }
  });
});

describe('assertOrganizationNotDeleted', () => {
  it('allows an organization that is not deleted', () => {
    expect(() => assertOrganizationNotDeleted({ deletedAt: null })).not.toThrow();
  });

  it('denies a deleted organization with 403', () => {
    expect(() => assertOrganizationNotDeleted({ deletedAt: new Date() })).toThrow(HttpException);
    try {
      assertOrganizationNotDeleted({ deletedAt: new Date() });
    } catch (error) {
      expect((error as HttpException).getStatus()).toBe(HttpStatus.FORBIDDEN);
    }
  });
});

describe('assertStrictSsoSession', () => {
  const VALID_FROM = new Date('2026-03-01T00:00:00.000Z');
  const BEFORE_BOUND = new Date(VALID_FROM.getTime() - 1);
  const AFTER_BOUND = new Date(VALID_FROM.getTime() + HOUR_MS);
  const gate = { providerId: 'org-acme', breakGlassUserId: 'user-9', sessionsValidFrom: VALID_FROM };
  const passwordSession = (userId: string) => ({ userId, sessionProviderId: null, sessionCreatedAt: AFTER_BOUND });
  const providerSession = (userId: string, sessionCreatedAt: Date | null) => ({
    userId,
    sessionProviderId: 'org-acme',
    sessionCreatedAt,
  });

  function refusal(session: Parameters<typeof assertStrictSsoSession>[1]): HttpException | null {
    try {
      assertStrictSsoSession(gate, session);
      return null;
    } catch (error) {
      return error instanceof HttpException ? error : null;
    }
  }

  it('passes when the organization has no strict provider', () => {
    expect(() => assertStrictSsoSession(null, passwordSession('user-1'))).not.toThrow();
  });

  it('passes for a session of the provider that started after the validity bound', () => {
    expect(() => assertStrictSsoSession(gate, providerSession('user-1', AFTER_BOUND))).not.toThrow();
  });

  it('passes for a session of the provider that started at the validity bound', () => {
    expect(() => assertStrictSsoSession(gate, providerSession('user-1', VALID_FROM))).not.toThrow();
  });

  it('refuses a session of the provider that started before the validity bound', () => {
    const error = refusal(providerSession('user-1', BEFORE_BOUND));

    expect(error?.getStatus()).toBe(HttpStatus.FORBIDDEN);
    expect(error?.getResponse()).toEqual({
      statusCode: 403,
      message: SSO_SESSION_REQUIRED_MESSAGE,
      error: SSO_SESSION_REQUIRED_ERROR,
    });
  });

  it('refuses a session of the provider with no creation time', () => {
    expect(refusal(providerSession('user-1', null))?.getStatus()).toBe(HttpStatus.FORBIDDEN);
  });

  it('refuses a session with no provider id', () => {
    const error = refusal(passwordSession('user-1'));

    expect(error?.getStatus()).toBe(HttpStatus.FORBIDDEN);
    expect(error?.getResponse()).toEqual({
      statusCode: 403,
      message: SSO_SESSION_REQUIRED_MESSAGE,
      error: SSO_SESSION_REQUIRED_ERROR,
    });
  });

  it('refuses a session of another provider', () => {
    const error = refusal({ userId: 'user-1', sessionProviderId: 'org-other', sessionCreatedAt: AFTER_BOUND });

    expect(error?.getStatus()).toBe(HttpStatus.FORBIDDEN);
    expect(error?.getResponse()).toEqual({
      statusCode: 403,
      message: SSO_SESSION_REQUIRED_MESSAGE,
      error: SSO_SESSION_REQUIRED_ERROR,
    });
  });

  it('passes for the break-glass account with no provider id', () => {
    expect(() => assertStrictSsoSession(gate, passwordSession('user-9'))).not.toThrow();
  });

  it('passes for the break-glass account with a session of the provider from before the validity bound', () => {
    expect(() => assertStrictSsoSession(gate, providerSession('user-9', BEFORE_BOUND))).not.toThrow();
  });

  it('refuses every password session when the provider names no break-glass account', () => {
    expect(() => assertStrictSsoSession({ ...gate, breakGlassUserId: null }, passwordSession('user-9'))).toThrow(
      HttpException,
    );
  });
});

describe('ban-rule parity: guard helper vs session-create hook', () => {
  const cases = [
    { name: 'not banned', user: { banned: false, banExpires: null } },
    { name: 'permanent ban', user: { banned: true, banExpires: null } },
    { name: 'expired ban', user: { banned: true, banExpires: past() } },
    { name: 'active ban', user: { banned: true, banExpires: future() } },
  ];

  it.each(cases)('agrees on the deny decision for $name', ({ user }) => {
    expect(guardDeniesBan(user)).toBe(sessionHookDeniesBan(user));
  });
});
