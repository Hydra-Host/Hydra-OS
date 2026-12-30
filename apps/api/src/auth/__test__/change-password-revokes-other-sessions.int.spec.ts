// Proves a hub /change-password ends every other session (DB and secondary storage) whatever the body says,
// while the caller stays signed in on a rotated cookie. Needs DATABASE_URL pointing at a migrated, disposable DB.
import { createAuthClient, type SecondaryStorage } from '@repo/auth';
import { createPrismaClient, type PrismaClient } from '@repo/database';
import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

const BASE = 'http://localhost/api/v1/auth';
const SESSION_COOKIE = 'better-auth.session_token';
const PASSWORD = 'original-password-123';
const NEW_PASSWORD = 'rotated-password-456';

const tokenBody = z.object({ token: z.string() });
const activeSessions = z.array(z.object({ token: z.string() }));

type Mode = 'database only' | 'database + secondary storage';

describe.each<Mode>(['database only', 'database + secondary storage'])(
  'change-password revokes other sessions (%s)',
  (mode) => {
    let prisma: PrismaClient;
    const userIds: string[] = [];

    beforeAll(() => {
      const connectionString = process.env.DATABASE_URL;
      if (!connectionString) throw new Error('DATABASE_URL is required for the change-password integration test');
      prisma = createPrismaClient({ connectionString });
    });

    afterAll(async () => {
      await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.account.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      await prisma.$disconnect();
    });

    function makeAuth() {
      const map = new Map<string, string>();
      const secondaryStorage: SecondaryStorage = {
        get: async (k) => map.get(k) ?? null,
        set: async (k, v) => {
          map.set(k, v);
        },
        delete: async (k) => {
          map.delete(k);
        },
        getAndDelete: async (k) => {
          const value = map.get(k) ?? null;
          map.delete(k);
          return value;
        },
        increment: async (k) => {
          const next = Number(map.get(k) ?? 0) + 1;
          map.set(k, String(next));
          return next;
        },
      };
      const auth = createAuthClient({
        prismaClient: prisma,
        secondaryStorage: mode === 'database + secondary storage' ? secondaryStorage : undefined,
        relaxOrigins: true,
        relaxBreachCheck: true,
        relaxEmailVerification: true,
        relaxRateLimit: true,
      });
      return { auth, map };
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

    async function signIn(auth: Auth, email: string) {
      const res = await call(auth, '/sign-in/email', { body: { email, password: PASSWORD } });
      expect(res.status).toBe(200);
      const cookie = sessionCookie(res);
      if (!cookie) throw new Error('sign-in returned no session cookie');
      return { cookie, token: tokenBody.parse(await res.json()).token };
    }

    async function sessionUserId(auth: Auth, cookie: string): Promise<string | null> {
      const res = await call(auth, '/get-session', { cookie });
      const body = z
        .object({ user: z.object({ id: z.string() }) })
        .nullable()
        .parse(await res.json());
      return body?.user.id ?? null;
    }

    async function setUp() {
      const { auth, map } = makeAuth();
      const email = `change-password-${randomUUID()}@example.com`;
      const signUp = await call(auth, '/sign-up/email', {
        body: { email, password: PASSWORD, name: email, firstName: 'Change', lastName: 'Password' },
      });
      expect(signUp.status).toBe(200);
      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      userIds.push(user.id);
      const a = await signIn(auth, email);
      const b = await signIn(auth, email);
      return { auth, map, userId: user.id, a, b };
    }

    async function expectOnlyCallerSessionLeft(ctx: Awaited<ReturnType<typeof setUp>>, res: Response): Promise<void> {
      expect(res.status).toBe(200);
      const newToken = z.object({ token: z.string().nullable() }).parse(await res.json()).token;
      expect(await sessionUserId(ctx.auth, ctx.b.cookie)).toBeNull();
      expect(await prisma.session.count({ where: { userId: ctx.userId } })).toBe(1);
      if (mode === 'database + secondary storage') {
        expect(ctx.map.has(ctx.b.token)).toBe(false);
        expect(ctx.map.has(ctx.a.token)).toBe(false);
        const index = activeSessions.parse(JSON.parse(ctx.map.get(`active-sessions-${ctx.userId}`) ?? 'null'));
        expect(index.map((entry) => entry.token)).toEqual([newToken]);
      }
    }

    it('revokes other sessions when the body omits revokeOtherSessions', async () => {
      const ctx = await setUp();
      const res = await call(ctx.auth, '/change-password', {
        cookie: ctx.a.cookie,
        body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      });
      await expectOnlyCallerSessionLeft(ctx, res);
    });

    it('revokes other sessions when the body sends revokeOtherSessions false', async () => {
      const ctx = await setUp();
      const res = await call(ctx.auth, '/change-password', {
        cookie: ctx.a.cookie,
        body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, revokeOtherSessions: false },
      });
      await expectOnlyCallerSessionLeft(ctx, res);
    });

    it('keeps the caller signed in on a rotated session cookie', async () => {
      const ctx = await setUp();
      const res = await call(ctx.auth, '/change-password', {
        cookie: ctx.a.cookie,
        body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      });
      expect(res.status).toBe(200);
      const rotated = sessionCookie(res);
      expect(rotated).toBeDefined();
      expect(await sessionUserId(ctx.auth, rotated ?? '')).toBe(ctx.userId);
      expect(await sessionUserId(ctx.auth, ctx.a.cookie)).toBeNull();
    });
  },
);
