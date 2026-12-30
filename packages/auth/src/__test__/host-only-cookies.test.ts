// Proves: the hub auth cookies carry the __Host- prefix over https, the old prefixed name is never read, and plain http keeps the unprefixed names.
// Setup: the fake database of sso-fake-database.ts, a stubbed identity provider, and BETTER_AUTH_URL or a staff hostname as the base URL.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuthClient } from '../index';
import { hostOnlyCookieOptions } from '../host-only-cookies';
import {
  buildDatabase,
  cookieHeader,
  PEPPER,
  PROVIDER_ID,
  providerRow,
  stubIdp,
  type Tables,
} from './sso-fake-database';

const HUB = 'https://hub.example.test';
const BASE_PATH = '/api/v1/auth';
const FIRST_USER = { sub: 'subject-first', email: 'first@acme.test', email_verified: true, name: 'First One' };
const SECOND_USER = { sub: 'subject-second', email: 'second@acme.test', email_verified: true, name: 'Second Two' };

function newAuth(staffHost?: Parameters<typeof createAuthClient>[0]['staffHost']) {
  const tables: Tables = {
    user: [],
    account: [],
    session: [],
    verification: [],
    member: [],
    invitation: [],
    ssoProvider: [providerRow()],
  };
  return createAuthClient({ prismaClient: buildDatabase(tables), ssoSecretPepper: PEPPER, relaxRateLimit: true, staffHost });
}

async function signIn(auth: ReturnType<typeof newAuth>, origin: string, claims: typeof FIRST_USER) {
  stubIdp(claims);
  const host = new URL(origin).host;
  const start = await auth.handler(
    new Request(`${origin}${BASE_PATH}/sign-in/sso`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, host },
      body: JSON.stringify({ providerId: PROVIDER_ID, callbackURL: `${origin}/` }),
    }),
  );
  const { url } = await start.json();
  const state = new URL(url).searchParams.get('state');
  const callback = await auth.handler(
    new Request(`${origin}${BASE_PATH}/sso/callback?code=auth-code&state=${state}`, {
      headers: { cookie: cookieHeader(start), host },
    }),
  );
  return { start, callback, setCookies: [...start.headers.getSetCookie(), ...callback.headers.getSetCookie()] };
}

function sessionPair(setCookies: string[]) {
  const line = setCookies.find((cookie) => cookie.includes('session_token='));
  if (!line) throw new Error('no session cookie was set');
  const [name = '', ...rest] = (line.split(';')[0] ?? '').split('=');
  return { name, value: rest.join('=') };
}

async function sessionEmail(auth: ReturnType<typeof newAuth>, origin: string, cookie: string) {
  const response = await auth.handler(
    new Request(`${origin}${BASE_PATH}/get-session`, { headers: { cookie, host: new URL(origin).host } }),
  );
  const body: { user?: { email?: string } } | null = await response.json();
  return body?.user?.email ?? null;
}

beforeEach(() => {
  vi.stubEnv('BETTER_AUTH_URL', HUB);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('hostOnlyCookieOptions', () => {
  it('prefixes the cookies and pins Secure for an https base URL', () => {
    expect(hostOnlyCookieOptions({ baseURL: HUB, basePath: BASE_PATH })).toEqual({
      useSecureCookies: false,
      cookiePrefix: '__Host-better-auth',
      defaultCookieAttributes: { secure: true },
    });
  });

  it('keeps the names for a plain http base URL', () => {
    expect(hostOnlyCookieOptions({ baseURL: 'http://hub.example.test', basePath: BASE_PATH })).toEqual({
      cookiePrefix: 'better-auth',
    });
  });

  it('reads the base URL from BETTER_AUTH_URL when none is given', () => {
    expect(hostOnlyCookieOptions({ baseURL: undefined, basePath: BASE_PATH })).toMatchObject({
      cookiePrefix: '__Host-better-auth',
    });
    vi.stubEnv('BETTER_AUTH_URL', 'http://hub.example.test');
    expect(hostOnlyCookieOptions({ baseURL: undefined, basePath: BASE_PATH })).toEqual({ cookiePrefix: 'better-auth' });
  });

  it('follows the protocol of a dynamic base URL', () => {
    const dynamic = (protocol: 'http' | 'https') => ({
      allowedHosts: ['hub.example.test'],
      fallback: HUB,
      protocol,
    });
    expect(hostOnlyCookieOptions({ baseURL: dynamic('https'), basePath: BASE_PATH })).toMatchObject({
      cookiePrefix: '__Host-better-auth',
    });
    expect(hostOnlyCookieOptions({ baseURL: dynamic('http'), basePath: BASE_PATH })).toEqual({
      cookiePrefix: 'better-auth',
    });
  });

  it('puts the host prefix in front of a custom cookie prefix', () => {
    expect(hostOnlyCookieOptions({ baseURL: HUB, basePath: BASE_PATH, cookiePrefix: 'example-auth' })).toMatchObject({
      cookiePrefix: '__Host-example-auth',
    });
  });

  it('refuses cross subdomain cookies', () => {
    expect(() =>
      hostOnlyCookieOptions({ baseURL: HUB, basePath: BASE_PATH, crossSubDomainCookies: { enabled: true } }),
    ).toThrow(/crossSubDomainCookies/);
  });
});

describe('hub auth cookies over https', () => {
  it('names every cookie of a sign-in with the host prefix and keeps host-only attributes', async () => {
    const { setCookies } = await signIn(newAuth(), HUB, FIRST_USER);

    expect(setCookies.length).toBeGreaterThan(0);
    for (const cookie of setCookies) {
      expect(cookie).toMatch(/^__Host-better-auth\./);
      expect(cookie).toMatch(/;\s*Secure/i);
      expect(cookie).toMatch(/;\s*Path=\/(;|$)/i);
      expect(cookie).toMatch(/;\s*HttpOnly/i);
      expect(cookie).not.toMatch(/;\s*Domain=/i);
    }
    expect(sessionPair(setCookies).name).toBe('__Host-better-auth.session_token');
  });

  it('keeps the host prefix on the cookies of a staff hostname', async () => {
    const staffHost = {
      host: 'staff.example.test',
      protocol: 'https' as const,
      fallbackBaseUrl: HUB,
      isStaffHostRequest: () => true,
    };
    const { setCookies } = await signIn(newAuth(staffHost), 'https://staff.example.test', FIRST_USER);

    expect(sessionPair(setCookies).name).toBe('__Host-better-auth.session_token');
    for (const cookie of setCookies) expect(cookie).toMatch(/^__Host-better-auth\./);
  });

  it('answers as the owner of the host prefixed cookie when another cookie carries the old prefixed name', async () => {
    const auth = newAuth();
    const first = sessionPair((await signIn(auth, HUB, FIRST_USER)).setCookies);
    const second = sessionPair((await signIn(auth, HUB, SECOND_USER)).setCookies);
    const legacyCookie = `__Secure-better-auth.session_token=${second.value}`;

    expect(await sessionEmail(auth, HUB, `${first.name}=${first.value}`)).toBe(FIRST_USER.email);
    expect(await sessionEmail(auth, HUB, `${legacyCookie}; ${first.name}=${first.value}`)).toBe(FIRST_USER.email);
  });

  it('gives no session to a cookie under the old prefixed name alone', async () => {
    const auth = newAuth();
    const first = sessionPair((await signIn(auth, HUB, FIRST_USER)).setCookies);

    expect(await sessionEmail(auth, HUB, `__Secure-better-auth.session_token=${first.value}`)).toBeNull();
  });
});

describe('hub auth cookies over plain http', () => {
  it('keeps the unprefixed names without Secure', async () => {
    const origin = 'http://hub.example.test';
    vi.stubEnv('BETTER_AUTH_URL', origin);
    const { setCookies } = await signIn(newAuth(), origin, FIRST_USER);

    expect(sessionPair(setCookies).name).toBe('better-auth.session_token');
    for (const cookie of setCookies) {
      expect(cookie).toMatch(/^better-auth\./);
      expect(cookie).not.toMatch(/;\s*Secure/i);
    }
  });
});
