// Proves the revoke and password routes end every session row of the user, in the database and in secondary
// storage, listed in the cached session index or not. Needs DATABASE_URL pointing at a migrated, disposable DB.
import { createAuthClient, SESSION_PAGE_SIZE, type SecondaryStorage } from '@repo/auth';
import { createPrismaClient, type PrismaClient } from '@repo/database';
import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

const BASE = 'http://localhost/api/v1/auth';
const SESSION_COOKIE = 'better-auth.session_token';
const PASSWORD = 'original-password-123';
const NEW_PASSWORD = 'rotated-password-456';
const UNLISTED_COUNT = 2;
const LISTED_COUNT = 2;
const BEYOND_ADAPTER_PAGE = 103;

const tokenBody = z.object({ token: z.string().nullable() });
const sessionIndex = z.array(z.object({ token: z.string(), expiresAt: z.number() }));

describe('revoke and password routes end every stored session', () => {
  let prisma: PrismaClient;
  const userIds: string[] = [];

  beforeAll(() => {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL is required for the session revocation integration test');
    prisma = createPrismaClient({ connectionString });
  });

  afterAll(async () => {
    await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.verification.deleteMany({ where: { identifier: { startsWith: 'reset-password:' } } });
    await prisma.account.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  function makeAuth() {
    const map = new Map<string, string>();
    const resetTokens: string[] = [];
    const failDelete = new Set<string>();
    const secondaryStorage: SecondaryStorage = {
      get: async (k) => map.get(k) ?? null,
      getAndDelete: async (k) => {
        const value = map.get(k) ?? null;
        map.delete(k);
        return value;
      },
      increment: async (k) => {
        const count = Number(map.get(k) ?? 0) + 1;
        map.set(k, String(count));
        return count;
      },
      set: async (k, v) => {
        map.set(k, v);
      },
      delete: async (k) => {
        if (failDelete.has(k)) throw new Error('storage unavailable');
        map.delete(k);
      },
    };
    const auth = createAuthClient({
      prismaClient: prisma,
      secondaryStorage,
      relaxOrigins: true,
      relaxBreachCheck: true,
      relaxEmailVerification: true,
      relaxRateLimit: true,
      sendResetPassword: async ({ token }) => {
        resetTokens.push(token);
      },
    });
    return { auth, map, resetTokens, failDelete };
  }

  type Auth = ReturnType<typeof makeAuth>['auth'];

  function call(auth: Auth, route: string, init: { body?: unknown; cookie?: string } = {}) {
    const headers = new Headers();
    if (init.body !== undefined) headers.set('content-type', 'application/json');
    if (init.cookie) headers.set('cookie', init.cookie);
    return auth.handler(
      new Request(`${BASE}${route}`, {
        method: init.body === undefined ? 'GET' : 'POST',
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      }),
    );
  }

  function sessionCookie(res: Response): string | undefined {
    return res.headers
      .getSetCookie()
      .map((header) => header.split(';')[0])
      .find((pair) => pair.startsWith(`${SESSION_COOKIE}=`) && pair.length > SESSION_COOKIE.length + 1);
  }

  async function signIn(auth: Auth, email: string, password = PASSWORD) {
    const res = await call(auth, '/sign-in/email', { body: { email, password } });
    expect(res.status).toBe(200);
    const cookie = sessionCookie(res);
    const token = tokenBody.parse(await res.json()).token;
    if (!cookie || !token) throw new Error('sign-in returned no session');
    return { cookie, token };
  }

  async function hasSession(auth: Auth, cookie: string): Promise<boolean> {
    const res = await call(auth, '/get-session', { cookie });
    return z.object({ user: z.object({ id: z.string() }) }).nullable().parse(await res.json()) !== null;
  }

  async function setUp(unlistedCount = UNLISTED_COUNT) {
    const { auth, map, resetTokens, failDelete } = makeAuth();
    const email = `revoke-stored-${randomUUID()}@example.com`;
    const signUp = await call(auth, '/sign-up/email', {
      body: { email, password: PASSWORD, name: email, firstName: 'Revoke', lastName: 'Stored' },
    });
    expect(signUp.status).toBe(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    userIds.push(user.id);
    const listed: Awaited<ReturnType<typeof signIn>>[] = [];
    for (let i = 0; i < LISTED_COUNT; i += 1) listed.push(await signIn(auth, email));
    const unlisted: Awaited<ReturnType<typeof signIn>>[] = [];
    for (let i = 0; i < unlistedCount; i += 1) unlisted.push(await signIn(auth, email));
    const indexKey = `active-sessions-${user.id}`;
    const dropped = new Set(unlisted.map((s) => s.token));
    const index = sessionIndex.parse(JSON.parse(map.get(indexKey) ?? '[]'));
    const indexed = new Set(index.map((entry) => entry.token));
    for (const session of [...listed, ...unlisted]) expect(indexed.has(session.token)).toBe(true);
    const kept = index.filter((entry) => !dropped.has(entry.token));
    expect(kept).toHaveLength(index.length - unlistedCount);
    map.set(indexKey, JSON.stringify(kept));
    const all = [...listed, ...unlisted];
    for (const session of all) expect(await hasSession(auth, session.cookie)).toBe(true);
    const rowCount = await prisma.session.count({ where: { userId: user.id } });
    return { auth, map, resetTokens, failDelete, email, userId: user.id, caller: listed[0], listed, unlisted, all, rowCount };
  }

  type Setup = Awaited<ReturnType<typeof setUp>>;

  const tokenKeysLeft = (ctx: Setup, tokens: string[]) => tokens.filter((token) => ctx.map.has(token));

  const expectNothingEnded = async (ctx: Setup) => {
    for (const session of ctx.all) expect(await hasSession(ctx.auth, session.cookie)).toBe(true);
    expect(await prisma.session.count({ where: { userId: ctx.userId } })).toBe(ctx.rowCount);
    expect(tokenKeysLeft(ctx, ctx.all.map((s) => s.token))).toHaveLength(ctx.all.length);
  };

  const expectOnlyCallerLeft = async (ctx: Setup) => {
    expect(await hasSession(ctx.auth, ctx.caller.cookie)).toBe(true);
    for (const session of ctx.all.slice(1)) expect(await hasSession(ctx.auth, session.cookie)).toBe(false);
    const rows = await prisma.session.findMany({ where: { userId: ctx.userId }, select: { token: true } });
    expect(rows.map((row) => row.token)).toEqual([ctx.caller.token]);
    expect(tokenKeysLeft(ctx, ctx.all.slice(1).map((s) => s.token))).toEqual([]);
    expect(tokenKeysLeft(ctx, [ctx.caller.token])).toEqual([ctx.caller.token]);
  };

  it('ends every session on revoke-sessions, listed or not', async () => {
    const ctx = await setUp();
    const res = await call(ctx.auth, '/revoke-sessions', { cookie: ctx.caller.cookie, body: {} });
    expect(res.status).toBe(200);
    for (const session of ctx.all) expect(await hasSession(ctx.auth, session.cookie)).toBe(false);
    expect(await prisma.session.count({ where: { userId: ctx.userId } })).toBe(0);
    expect(tokenKeysLeft(ctx, ctx.all.map((s) => s.token))).toEqual([]);
  });

  it('keeps only the caller on revoke-other-sessions, in both stores', async () => {
    const ctx = await setUp();
    const res = await call(ctx.auth, '/revoke-other-sessions', { cookie: ctx.caller.cookie, body: {} });
    expect(res.status).toBe(200);
    await expectOnlyCallerLeft(ctx);
  });

  it('keeps only the new session on change-password, in both stores', async () => {
    const ctx = await setUp();
    const res = await call(ctx.auth, '/change-password', {
      cookie: ctx.caller.cookie,
      body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
    });
    expect(res.status).toBe(200);
    const newCookie = sessionCookie(res);
    const newToken = tokenBody.parse(await res.json()).token;
    expect(newCookie).toBeDefined();
    expect(await hasSession(ctx.auth, newCookie ?? '')).toBe(true);
    for (const session of ctx.all) expect(await hasSession(ctx.auth, session.cookie)).toBe(false);
    const rows = await prisma.session.findMany({ where: { userId: ctx.userId }, select: { token: true } });
    expect(rows.map((row) => row.token)).toEqual([newToken]);
    expect(tokenKeysLeft(ctx, ctx.all.map((s) => s.token))).toEqual([]);
  });

  it('ends every session on reset-password, listed or not', async () => {
    const ctx = await setUp();
    const request = await call(ctx.auth, '/request-password-reset', {
      body: { email: ctx.email, redirectTo: 'http://localhost/reset' },
    });
    expect(request.status).toBe(200);
    const [resetToken] = ctx.resetTokens;
    expect(resetToken).toBeDefined();
    const res = await call(ctx.auth, '/reset-password', { body: { token: resetToken, newPassword: NEW_PASSWORD } });
    expect(res.status).toBe(200);
    for (const session of ctx.all) expect(await hasSession(ctx.auth, session.cookie)).toBe(false);
    expect(await prisma.session.count({ where: { userId: ctx.userId } })).toBe(0);
    expect(tokenKeysLeft(ctx, ctx.all.map((s) => s.token))).toEqual([]);
  });

  it('ends no session when change-password is refused for a wrong current password', async () => {
    const ctx = await setUp();
    const res = await call(ctx.auth, '/change-password', {
      cookie: ctx.caller.cookie,
      body: { currentPassword: 'not-the-password-999', newPassword: NEW_PASSWORD },
    });
    expect(res.status).toBe(400);
    await expectNothingEnded(ctx);
  });

  it('ends no session when reset-password is refused for an unknown token', async () => {
    const ctx = await setUp();
    const res = await call(ctx.auth, '/reset-password', { body: { token: 'unknown-token', newPassword: NEW_PASSWORD } });
    expect(res.status).toBe(400);
    await expectNothingEnded(ctx);
  });

  it('ends no session when revoke-sessions has no signed-in caller', async () => {
    const ctx = await setUp();
    const res = await call(ctx.auth, '/revoke-sessions', { body: {} });
    expect(res.status).toBe(401);
    await expectNothingEnded(ctx);
  });

  it('ends every session of a user that holds more rows than one adapter page', async () => {
    const ctx = await setUp(BEYOND_ADAPTER_PAGE);
    expect(ctx.rowCount).toBeGreaterThan(100);
    const res = await call(ctx.auth, '/revoke-sessions', { cookie: ctx.caller.cookie, body: {} });
    expect(res.status).toBe(200);
    for (const session of ctx.all) expect(await hasSession(ctx.auth, session.cookie)).toBe(false);
    expect(await prisma.session.count({ where: { userId: ctx.userId } })).toBe(0);
    expect(tokenKeysLeft(ctx, ctx.all.map((s) => s.token))).toEqual([]);
  }, 120_000);

  it('keeps only the caller on revoke-other-sessions when the user holds more rows than one adapter page', async () => {
    const ctx = await setUp(BEYOND_ADAPTER_PAGE);
    const res = await call(ctx.auth, '/revoke-other-sessions', { cookie: ctx.caller.cookie, body: {} });
    expect(res.status).toBe(200);
    await expectOnlyCallerLeft(ctx);
  }, 120_000);

  it('ends every session of a user that holds more rows than the page the plugin reads', async () => {
    const ctx = await setUp(0);
    const now = Date.now();
    await prisma.session.createMany({
      data: Array.from({ length: SESSION_PAGE_SIZE + 1 }, (_, index) => ({
        userId: ctx.userId,
        token: `seeded-${randomUUID()}-${index}`,
        expiresAt: new Date(now + 86_400_000),
      })),
    });
    expect(await prisma.session.count({ where: { userId: ctx.userId } })).toBeGreaterThan(SESSION_PAGE_SIZE);
    const res = await call(ctx.auth, '/revoke-other-sessions', { cookie: ctx.caller.cookie, body: {} });
    expect(res.status).toBe(200);
    const rows = await prisma.session.findMany({ where: { userId: ctx.userId }, select: { token: true } });
    expect(rows.map((row) => row.token)).toEqual([ctx.caller.token]);
  }, 120_000);

  it('answers with a server error when one storage entry cannot be deleted, and ends the others', async () => {
    const ctx = await setUp();
    const stuck = ctx.unlisted[0];
    ctx.failDelete.add(stuck.token);
    const res = await call(ctx.auth, '/revoke-sessions', { cookie: ctx.caller.cookie, body: {} });
    expect(res.status).toBe(500);
    const others = ctx.all.filter((entry) => entry !== stuck);
    for (const session of others) expect(await hasSession(ctx.auth, session.cookie)).toBe(false);
    expect(tokenKeysLeft(ctx, others.map((s) => s.token))).toEqual([]);
    expect(await prisma.session.count({ where: { userId: ctx.userId } })).toBe(0);
  });
});
