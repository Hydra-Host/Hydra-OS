import { describe, expect, it, vi } from 'vitest';
import { findPasswordResetUserId, isBreakGlassAccount } from '../sso-required-gate';

describe('isBreakGlassAccount', () => {
  it('is true for the user that the provider names', () => {
    expect(isBreakGlassAccount({ breakGlassUserId: 'user-1' }, 'user-1')).toBe(true);
  });

  it('is false for another user', () => {
    expect(isBreakGlassAccount({ breakGlassUserId: 'user-1' }, 'user-2')).toBe(false);
  });

  it('is false for each user when the provider names nobody', () => {
    expect(isBreakGlassAccount({ breakGlassUserId: null }, 'user-1')).toBe(false);
  });
});

describe('findPasswordResetUserId', () => {
  it('reads the token from the body first, then the query, and returns the user of the verification row', async () => {
    const find = vi.fn(async () => ({ value: 'user-1' }));
    expect(await findPasswordResetUserId({ token: 'body-token' }, { token: 'query-token' }, find)).toBe('user-1');
    expect(find).toHaveBeenLastCalledWith('reset-password:body-token');
    expect(await findPasswordResetUserId({}, { token: 'query-token' }, find)).toBe('user-1');
    expect(find).toHaveBeenLastCalledWith('reset-password:query-token');
  });

  it('is undefined without a token or for an unknown token', async () => {
    const find = vi.fn(async () => null);
    expect(await findPasswordResetUserId({}, undefined, find)).toBeUndefined();
    expect(find).not.toHaveBeenCalled();
    expect(await findPasswordResetUserId({ token: 'unknown' }, null, find)).toBeUndefined();
  });
});
