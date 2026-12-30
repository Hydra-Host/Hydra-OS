// Drives real sign-ins (incl. the full 2FA flow) through createAuthClient against a disposable DB,
// proving ctx.context.newSession really stays null during a 2FA-gated password step. Needs DATABASE_URL.
import { createAuthClient } from '@repo/auth';
import { requireSystemRoleId } from '@repo/auth/rbac';
import { createPrismaClientOptions, OrganizationMembershipRole } from '@repo/database';
import { createHmac, randomUUID } from 'crypto';
import { EventLogRepository } from 'src/event-log/event-log.repository';
import { EventLogService } from 'src/event-log/event-log.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildOnSignIn } from '../auth-client.module';

const BASE = 'http://localhost/api/v1/auth';
const SESSION_COOKIE = 'better-auth.session_token';
const TWO_FACTOR_COOKIE = 'better-auth.two_factor';
const PASSWORD = 'original-password-123';
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const connectionString = process.env.DATABASE_URL;

// RFC 4226/6238 TOTP, matching the secret format better-auth's totpURI advertises (base32, the way an
// authenticator app would read it) and the HMAC-SHA1/6-digit/30s defaults this repo's twoFactor() uses.
function base32Decode(secret: string): Buffer {
  const cleaned = secret.replace(/=+$/g, '').toUpperCase();
  let buffer = 0;
  let bits = 0;
  const bytes: number[] = [];
  for (const char of cleaned) {
    const value = BASE32_ALPHABET.indexOf(char);
    if (value === -1) throw new Error('totp secret is not base32');
    buffer = (buffer << 5) | value;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function totpCode(secret: string, now = Date.now()): string {
  const counter = Math.floor(now / 1000 / 30);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac('sha1', base32Decode(secret)).update(buffer).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

describe.skipIf(!connectionString)('sign-in event logging (integration, real better-auth pipeline)', () => {
  let prisma: PrismaClient;
  let systemMemberRoleId: string;
  const userIds: string[] = [];
  const organizationIds: string[] = [];
  const logger = { log: () => {}, error: () => {}, warn: () => {}, debug: () => {}, verbose: () => {} };

  beforeAll(async () => {
    prisma = new PrismaClient(createPrismaClientOptions({ connectionString: connectionString! }));
    systemMemberRoleId = await requireSystemRoleId(prisma, OrganizationMembershipRole.Member);
  });

  afterAll(async () => {
    await prisma.eventLog.deleteMany({ where: { actorId: { in: userIds } } });
    await prisma.organization.deleteMany({ where: { id: { in: organizationIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  function makeAuth() {
    const eventLog = new EventLogService(new EventLogRepository(prisma), logger as never, {} as never);
    const contextService = { requestFields: () => ({}), requestId: null };
    const auth = createAuthClient({
      prismaClient: prisma,
      relaxOrigins: true,
      relaxBreachCheck: true,
      relaxEmailVerification: true,
      relaxRateLimit: true,
      onSignIn: buildOnSignIn(eventLog, contextService as never, {
        findStrictByBreakGlassUser: async () => [],
        findOrganizationIdOfProvider: async () => null,
      }),
    });
    return auth;
  }

  type Auth = ReturnType<typeof makeAuth>;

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

  function cookieNamed(res: Response, name: string): string | undefined {
    return res.headers
      .getSetCookie()
      .map((header) => header.split(';')[0])
      .find((pair) => pair.startsWith(`${name}=`) && pair.length > name.length + 1);
  }

  async function signUpWithOrg() {
    const auth = makeAuth();
    const email = `sign-in-events-${randomUUID()}@example.com`;
    const signUp = await call(auth, '/sign-up/email', {
      body: { email, password: PASSWORD, name: email, firstName: 'Sign', lastName: 'In' },
    });
    expect(signUp.status).toBe(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    userIds.push(user.id);
    const org = await prisma.organization.create({
      data: { name: `sign-in-events-${randomUUID()}`, tenantType: 'SupplyCustomer' },
    });
    organizationIds.push(org.id);
    await prisma.member.create({
      data: {
        userId: user.id,
        organizationId: org.id,
        role: OrganizationMembershipRole.Member,
        assignedRoleId: systemMemberRoleId,
        isDefaultOrg: true,
      },
    });
    return { auth, email, userId: user.id, organizationId: org.id };
  }

  function signedInEvents(userId: string) {
    return prisma.eventLog.findMany({
      where: { actorId: userId, actionKey: 'session.signed-in' },
      orderBy: { createdAt: 'asc' },
    });
  }

  it('writes exactly one event, tagged mechanism password and twoFactorVerified false, for a plain sign-in', async () => {
    const { auth, email, userId, organizationId } = await signUpWithOrg();

    const res = await call(auth, '/sign-in/email', { body: { email, password: PASSWORD } });
    expect(res.status).toBe(200);

    const rows = await signedInEvents(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ organizationId, outcome: 'SUCCEEDED' });
    expect(rows[0].metadata).toMatchObject({ mechanism: 'password', twoFactorVerified: false });
  });

  it('writes nothing for a wrong password', async () => {
    const { auth, email, userId } = await signUpWithOrg();

    const res = await call(auth, '/sign-in/email', { body: { email, password: 'the-wrong-password' } });
    expect(res.status).toBe(401);

    expect(await signedInEvents(userId)).toHaveLength(0);
  });

  it('a 2FA-gated sign-in logs nothing at the password step, and exactly one event at verify-totp tagged twoFactorVerified true', async () => {
    const { auth, email, userId } = await signUpWithOrg();

    // Plain sign-in to get a session for enrollment; it's a genuine sign-in and logs its own event,
    // so later assertions diff against a captured baseline rather than zero.
    const firstSignIn = await call(auth, '/sign-in/email', { body: { email, password: PASSWORD } });
    expect(firstSignIn.status).toBe(200);
    const sessionCookie = cookieNamed(firstSignIn, SESSION_COOKIE);
    if (!sessionCookie) throw new Error('first sign-in returned no session cookie');

    const enable = await call(auth, '/two-factor/enable', { cookie: sessionCookie, body: { password: PASSWORD } });
    expect(enable.status).toBe(200);
    const { totpURI } = z.object({ totpURI: z.string() }).parse(await enable.json());
    const secret = new URL(totpURI).searchParams.get('secret');
    if (!secret) throw new Error('totpURI has no secret param');

    // Confirming enrollment also calls setSessionCookie (rotates the session on new enrollment), so
    // it logs its own event too — hence the baseline captured here, not zero.
    const confirm = await call(auth, '/two-factor/verify-totp', {
      cookie: sessionCookie,
      body: { code: totpCode(secret) },
    });
    expect(confirm.status).toBe(200);
    const baseline = (await signedInEvents(userId)).length;

    // The settling assertion: the password step alone produces no event — the two-factor plugin's
    // own after-hook nulls ctx.context.newSession before ours runs.
    const secondSignIn = await call(auth, '/sign-in/email', { body: { email, password: PASSWORD } });
    expect(secondSignIn.status).toBe(200);
    const { twoFactorRedirect } = z.object({ twoFactorRedirect: z.boolean() }).parse(await secondSignIn.json());
    expect(twoFactorRedirect).toBe(true);
    expect(await signedInEvents(userId)).toHaveLength(baseline);

    const twoFactorCookie = cookieNamed(secondSignIn, TWO_FACTOR_COOKIE);
    if (!twoFactorCookie) throw new Error('2FA-redirected sign-in returned no pending two-factor cookie');

    const verify = await call(auth, '/two-factor/verify-totp', {
      cookie: twoFactorCookie,
      body: { code: totpCode(secret) },
    });
    expect(verify.status).toBe(200);

    const rows = await signedInEvents(userId);
    expect(rows).toHaveLength(baseline + 1);
    expect(rows[rows.length - 1].metadata).toMatchObject({ mechanism: 'password', twoFactorVerified: true });
  });
});
