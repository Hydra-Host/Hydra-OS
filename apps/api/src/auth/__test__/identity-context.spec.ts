import { UnauthorizedException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { actorUserId, AuthType, type IdentityContext } from '../identity-context';

describe('actorUserId', () => {
  it('reads the session user for a session identity', () => {
    const identity = {
      authType: AuthType.Session,
      session: { user: { id: 'user-session' } },
    } as unknown as IdentityContext;
    expect(actorUserId(identity)).toBe('user-session');
  });

  it('reads the key owner for an api key identity, not the key reference', () => {
    const identity = {
      authType: AuthType.ApiKey,
      apiKey: { id: 'ak-1', referenceId: 'ref-1' },
      user: { id: 'user-key' },
    } as unknown as IdentityContext;
    expect(actorUserId(identity)).toBe('user-key');
  });

  it('rejects an identity with an unknown auth type', () => {
    const identity = { authType: 'device' } as unknown as IdentityContext;
    expect(() => actorUserId(identity)).toThrow(UnauthorizedException);
  });
});
