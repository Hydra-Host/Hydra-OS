// Pins the stored-session revocation plugin of the hub auth instance: its four routes, the database read in
// the before hook, and the after hook's skips. The HTTP path is covered by the int spec in apps/api.
import type { PrismaClient } from '@repo/database';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError } from 'better-auth/api';
import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { createAuthClient } from '../index';
import { SessionEndError } from '../session-revocation';

const PLUGIN_ID = 'end-stored-sessions-on-revoke';
const SECRET = 'secret';
const PATHS = ['/revoke-sessions', '/revoke-other-sessions', '/change-password', '/reset-password'];

function plugin(options: Partial<Parameters<typeof createAuthClient>[0]> = {}) {
  const auth = createAuthClient({ prismaClient: {} as PrismaClient, ...options });
  const plugins: BetterAuthPlugin[] = auth.options.plugins;
  return plugins.find((candidate) => candidate.id === PLUGIN_ID);
}

function hooks() {
  const before = plugin()?.hooks?.before?.[0];
  const after = plugin()?.hooks?.after?.[0];
  if (!before || !after) throw new Error(`${PLUGIN_ID} lacks a before or after hook`);
  return { before, after };
}

function signedSessionCookie(token: string) {
  const signature = createHmac('sha256', SECRET).update(token).digest('base64');
  return `session_token=${encodeURIComponent(`${token}.${signature}`)}`;
}

interface PageQuery {
  where: { field: string; value: string; operator?: string }[];
  limit: number;
}

const FUTURE = new Date(Date.now() + 86_400_000);
const PAST = new Date(Date.now() - 86_400_000);

function row(index: number, token: string, expiresAt: Date = FUTURE) {
  return { id: `id-${String(index).padStart(6, '0')}`, token, expiresAt };
}

function keysetRows(rows: ReturnType<typeof row>[]) {
  return async (query: PageQuery) => {
    const after = query.where.find((clause) => clause.field === 'id')?.value;
    return rows.filter((candidate) => after === undefined || candidate.id > after).slice(0, query.limit);
  };
}

function fakeContext(overrides: { sessionToken?: string; sessionUserId?: string; verificationValue?: string } = {}) {
  const findMany = vi.fn(async (_query: PageQuery) => [row(1, 'a'), row(2, 'b'), row(3, 'c')]);
  const deleteSessions = vi.fn(async (_tokens: string[]) => undefined);
  const logError = vi.fn();
  const findVerificationValue = vi.fn(async () =>
    overrides.verificationValue ? { value: overrides.verificationValue } : null,
  );
  const findSession = vi.fn(async () =>
    overrides.sessionUserId
      ? { session: { token: overrides.sessionToken ?? 'a' }, user: { id: overrides.sessionUserId } }
      : null,
  );
  const context = {
    secret: SECRET,
    authCookies: { sessionToken: { name: 'session_token' } },
    adapter: { findMany },
    internalAdapter: { findSession, findVerificationValue, deleteSessions },
    logger: { error: logError },
    returned: undefined as unknown,
  };
  const request = (path: string, extra: { body?: unknown; query?: unknown; cookie?: string | null } = {}) => ({
    path,
    body: extra.body,
    query: extra.query,
    context,
    headers: extra.cookie === null ? new Headers() : new Headers({ cookie: signedSessionCookie(extra.cookie ?? 'a') }),
  });
  return { context, request, findMany, deleteSessions, findVerificationValue, findSession, logError };
}

describe('stored session revocation', () => {
  it('is registered by default and when every local-dev relaxation is on', () => {
    expect(plugin()).toBeDefined();
    expect(
      plugin({ relaxBreachCheck: true, relaxEmailVerification: true, relaxRateLimit: true }),
    ).toBeDefined();
  });

  it('matches exactly the four revoking routes in both hooks', () => {
    const { before, after } = hooks();
    for (const hook of [before, after]) {
      for (const path of PATHS) expect(hook.matcher({ path } as never)).toBe(true);
      for (const path of ['/sign-in/email', '/revoke-session', '/list-sessions', '/request-password-reset']) {
        expect(hook.matcher({ path } as never)).toBe(false);
      }
    }
  });

  it('reads the sessions of the caller from the database and deletes all of them after revoke-sessions', async () => {
    const { before, after } = hooks();
    const fake = fakeContext({ sessionUserId: 'user-1' });
    const request = fake.request('/revoke-sessions');
    await before.handler(request as never);
    expect(fake.findMany).toHaveBeenCalledWith({
      model: 'session',
      where: [{ field: 'userId', value: 'user-1' }],
      select: ['id', 'token', 'expiresAt'],
      sortBy: { field: 'id', direction: 'asc' },
      limit: 500,
    });
    await after.handler(request as never);
    expect(fake.deleteSessions).toHaveBeenCalledWith(['a', 'b', 'c']);
  });

  it('keeps the caller token for revoke-other-sessions only', async () => {
    const { before, after } = hooks();
    const other = fakeContext({ sessionUserId: 'user-1', sessionToken: 'a' });
    const otherRequest = other.request('/revoke-other-sessions');
    await before.handler(otherRequest as never);
    await after.handler(otherRequest as never);
    expect(other.deleteSessions).toHaveBeenCalledWith(['b', 'c']);

    const change = fakeContext({ sessionUserId: 'user-1', sessionToken: 'a' });
    const changeRequest = change.request('/change-password');
    await before.handler(changeRequest as never);
    await after.handler(changeRequest as never);
    expect(change.deleteSessions).toHaveBeenCalledWith(['a', 'b', 'c']);
  });

  it('does nothing without a session on the session-bound routes', async () => {
    const { before, after } = hooks();
    const noCookie = fakeContext({ sessionUserId: 'user-1' });
    const noCookieRequest = noCookie.request('/revoke-sessions', { cookie: null });
    await before.handler(noCookieRequest as never);
    await after.handler(noCookieRequest as never);
    expect(noCookie.findMany).not.toHaveBeenCalled();
    expect(noCookie.deleteSessions).not.toHaveBeenCalled();

    const noSession = fakeContext();
    const noSessionRequest = noSession.request('/revoke-sessions');
    await before.handler(noSessionRequest as never);
    await after.handler(noSessionRequest as never);
    expect(noSession.findMany).not.toHaveBeenCalled();
    expect(noSession.deleteSessions).not.toHaveBeenCalled();
  });

  it('resolves the user of a reset token from the body or the query without consuming it', async () => {
    const { before, after } = hooks();
    const fromBody = fakeContext({ verificationValue: 'user-2' });
    const bodyRequest = fromBody.request('/reset-password', { body: { token: 'tok-1', newPassword: 'x' } });
    await before.handler(bodyRequest as never);
    expect(fromBody.findVerificationValue).toHaveBeenCalledWith('reset-password:tok-1');
    expect(fromBody.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: [{ field: 'userId', value: 'user-2' }] }));
    await after.handler(bodyRequest as never);
    expect(fromBody.deleteSessions).toHaveBeenCalledWith(['a', 'b', 'c']);

    const fromQuery = fakeContext({ verificationValue: 'user-2' });
    await before.handler(fromQuery.request('/reset-password', { body: {}, query: { token: 'tok-2' } }) as never);
    expect(fromQuery.findVerificationValue).toHaveBeenCalledWith('reset-password:tok-2');
  });

  it('does nothing for an unknown or missing reset token', async () => {
    const { before, after } = hooks();
    const unknown = fakeContext();
    const unknownRequest = unknown.request('/reset-password', { body: { token: 'nope' } });
    await before.handler(unknownRequest as never);
    await after.handler(unknownRequest as never);
    expect(unknown.findMany).not.toHaveBeenCalled();
    expect(unknown.deleteSessions).not.toHaveBeenCalled();

    const missing = fakeContext({ verificationValue: 'user-2' });
    await before.handler(missing.request('/reset-password', { body: {} }) as never);
    expect(missing.findVerificationValue).not.toHaveBeenCalled();
  });

  it('deletes nothing when the route was refused', async () => {
    const { before, after } = hooks();
    const fake = fakeContext({ sessionUserId: 'user-1' });
    const request = fake.request('/change-password');
    await before.handler(request as never);
    fake.context.returned = new APIError('BAD_REQUEST', { message: 'Invalid password' });
    await after.handler(request as never);
    expect(fake.deleteSessions).not.toHaveBeenCalled();
  });

  it('reads every page of sessions by id until a short page', async () => {
    const { before, after } = hooks();
    const fake = fakeContext({ sessionUserId: 'user-1', sessionToken: 'row-0' });
    const rows = Array.from({ length: 1203 }, (_, index) => row(index, `row-${index}`));
    fake.findMany.mockImplementation(keysetRows(rows));
    const request = fake.request('/revoke-other-sessions');
    await before.handler(request as never);
    expect(fake.findMany.mock.calls.map(([query]) => query.where.find((clause) => clause.field === 'id'))).toEqual([
      undefined,
      { field: 'id', value: rows[499]?.id, operator: 'gt' },
      { field: 'id', value: rows[999]?.id, operator: 'gt' },
    ]);
    await after.handler(request as never);
    expect(fake.deleteSessions).toHaveBeenCalledTimes(1);
    expect(fake.deleteSessions.mock.calls[0]?.[0]).toEqual(rows.slice(1).map((entry) => entry.token));
  });

  it('collects every remaining token when a row of an already read page is deleted between pages', async () => {
    const { before, after } = hooks();
    const fake = fakeContext({ sessionUserId: 'user-1', sessionToken: 'none' });
    const rows = Array.from({ length: 1203 }, (_, index) => row(index, `row-${index}`));
    const read = keysetRows(rows);
    let removed: ReturnType<typeof row> | undefined;
    fake.findMany.mockImplementation(async (query: PageQuery) => {
      const page = await read(query);
      if (!query.where.some((clause) => clause.field === 'id')) [removed] = rows.splice(10, 1);
      return page;
    });
    const request = fake.request('/revoke-sessions');
    await before.handler(request as never);
    await after.handler(request as never);
    const deleted = new Set(fake.deleteSessions.mock.calls[0]?.[0]);
    expect(rows.every((entry) => deleted.has(entry.token))).toBe(true);
    expect(removed && deleted.has(removed.token)).toBe(true);
  });

  it('leaves expired rows out of the tokens it deletes', async () => {
    const { before, after } = hooks();
    const fake = fakeContext({ sessionUserId: 'user-1' });
    fake.findMany.mockImplementation(async () => [row(1, 'a'), row(2, 'old', PAST), row(3, 'c')]);
    const request = fake.request('/revoke-sessions');
    await before.handler(request as never);
    await after.handler(request as never);
    expect(fake.deleteSessions).toHaveBeenCalledWith(['a', 'c']);
  });

  it('reads one more page when the last page is exactly full', async () => {
    const { before } = hooks();
    const fake = fakeContext({ sessionUserId: 'user-1' });
    const rows = Array.from({ length: 500 }, (_, index) => row(index, `row-${index}`));
    fake.findMany.mockImplementation(keysetRows(rows));
    await before.handler(fake.request('/revoke-sessions') as never);
    expect(fake.findMany).toHaveBeenCalledTimes(2);
  });

  it('retries each token on its own after a batch failure and still throws when one fails', async () => {
    const { before, after } = hooks();
    const fake = fakeContext({ sessionUserId: 'user-1' });
    fake.deleteSessions.mockImplementation(async (tokens: string[]) => {
      if (tokens.length > 1 || tokens[0] === 'b') throw new Error('storage down');
    });
    const request = fake.request('/revoke-sessions');
    await before.handler(request as never);
    const error: unknown = await after.handler(request as never).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SessionEndError);
    if (!(error instanceof SessionEndError)) throw error;
    expect(error.message).toBe('could not end 1 of 3 sessions');
    expect(error.errors).toHaveLength(1);
    expect(error.cause).toEqual(new Error('storage down'));
    expect(fake.deleteSessions.mock.calls.map(([tokens]) => tokens)).toEqual([['a', 'b', 'c'], ['a'], ['b'], ['c']]);
    expect(fake.logError).toHaveBeenCalledTimes(1);
    const logged = String(fake.logError.mock.calls[0]?.[0]);
    expect(logged).toContain('user-1');
    expect(logged).toContain('/revoke-sessions');
  });

  it('throws out of the before hook, and deletes nothing in the after hook, when a read fails', async () => {
    const { before, after } = hooks();
    const reads: [string, (fake: ReturnType<typeof fakeContext>) => void, string][] = [
      ['findSession', (fake) => fake.findSession.mockRejectedValue(new Error('read failed')), '/revoke-sessions'],
      ['findMany', (fake) => fake.findMany.mockRejectedValue(new Error('read failed')), '/revoke-sessions'],
      [
        'findVerificationValue',
        (fake) => fake.findVerificationValue.mockRejectedValue(new Error('read failed')),
        '/reset-password',
      ],
    ];
    for (const [, fail, path] of reads) {
      const fake = fakeContext({ sessionUserId: 'user-1', verificationValue: 'user-2' });
      fail(fake);
      const request = fake.request(path, { body: { token: 'tok' } });
      await expect(before.handler(request as never)).rejects.toThrow('read failed');
      await after.handler(request as never);
      expect(fake.deleteSessions).not.toHaveBeenCalled();
    }
  });

  it('succeeds when the per-token retry clears a transient batch failure', async () => {
    const { before, after } = hooks();
    const fake = fakeContext({ sessionUserId: 'user-1' });
    fake.deleteSessions.mockRejectedValueOnce(new Error('blip'));
    const request = fake.request('/revoke-sessions');
    await before.handler(request as never);
    await expect(after.handler(request as never)).resolves.not.toThrow();
    expect(fake.deleteSessions).toHaveBeenCalledTimes(4);
  });
});
