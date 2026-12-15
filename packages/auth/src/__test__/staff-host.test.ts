// Proves: with a staff hostname the auth client builds the redirect URI of the hostname of the request, ignores forwarded headers, and stamps each session with its hostname.
// Setup: the fake database of sso-fake-database.ts, a stubbed identity provider, BASE_URL set as the hub has it, and requests that set the Host header.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuthClient } from '../index';
import { buildDatabase, cookieHeader, PEPPER, PROVIDER_ID, providerRow, stubIdp, type Tables } from './sso-fake-database';

const STAFF_HOST = 'staff.example.test';
const CUSTOMER_HOST = 'app.example.test';
const CLAIMS = { sub: 'subject-1', email: 'ada@acme.test', email_verified: true, name: 'Ada Lovelace' };

let onStaff = false;
let tables: Tables;
let auth: ReturnType<typeof createAuthClient>;

function emptyTables(): Tables {
  return { user: [], account: [], session: [], verification: [], member: [], invitation: [], ssoProvider: [providerRow()] };
}

function post(host: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  onStaff = host === STAFF_HOST;
  return auth.handler(
    new Request(`https://${host}/api/v1/auth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: `https://${host}`, host, ...headers },
      body: JSON.stringify(body),
    }),
  );
}

async function startSso(host: string, headers: Record<string, string> = {}) {
  const response = await post(host, '/sign-in/sso', { providerId: PROVIDER_ID, callbackURL: `https://${host}/` }, headers);
  const body: { url?: string } = await response.json();
  return { response, authorizeUrl: body.url ? new URL(body.url) : null };
}

async function signIn(host: string) {
  const start = await startSso(host);
  const state = start.authorizeUrl?.searchParams.get('state');
  const callback = await auth.handler(
    new Request(`https://${host}/api/v1/auth/sso/callback?code=auth-code&state=${state}`, {
      headers: { cookie: cookieHeader(start.response), host },
    }),
  );
  return { callback, cookie: cookieHeader(callback) };
}

beforeEach(() => {
  vi.stubEnv('BASE_URL', `https://${CUSTOMER_HOST}`);
  onStaff = false;
  tables = emptyTables();
  auth = createAuthClient({
    prismaClient: buildDatabase(tables),
    ssoSecretPepper: PEPPER,
    relaxRateLimit: true,
    staffHost: {
      host: STAFF_HOST,
      protocol: 'https',
      fallbackBaseUrl: `https://${CUSTOMER_HOST}`,
      isStaffHostRequest: () => onStaff,
    },
  });
  stubIdp(CLAIMS);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('createAuthClient with a staff hostname', () => {
  it('builds the redirect URI on the staff hostname for a request on it', async () => {
    const { response, authorizeUrl } = await startSso(STAFF_HOST);

    expect(response.status).toBe(200);
    expect(authorizeUrl?.searchParams.get('redirect_uri')).toBe(`https://${STAFF_HOST}/api/v1/auth/sso/callback`);
  });

  it('keeps the fallback redirect URI for each other hostname', async () => {
    const { response, authorizeUrl } = await startSso(CUSTOMER_HOST);

    expect(response.status).toBe(200);
    expect(authorizeUrl?.searchParams.get('redirect_uri')).toBe(`https://${CUSTOMER_HOST}/api/v1/auth/sso/callback`);
  });

  it('ignores a forged X-Forwarded-Host', async () => {
    const { response, authorizeUrl } = await startSso(CUSTOMER_HOST, {
      'x-forwarded-host': STAFF_HOST,
      'x-forwarded-proto': 'https',
    });

    expect(response.status).toBe(200);
    expect(authorizeUrl?.searchParams.get('redirect_uri')).toBe(`https://${CUSTOMER_HOST}/api/v1/auth/sso/callback`);
  });

  it('stamps a session with the hostname that created it', async () => {
    const onStaffHost = await signIn(STAFF_HOST);

    expect(onStaffHost.callback.status).toBe(302);
    expect(onStaffHost.callback.headers.get('location')).toBe(`https://${STAFF_HOST}/`);
    expect(tables.session?.at(-1)).toMatchObject({ staffHost: true });
    const sessionCookies = onStaffHost.callback.headers.getSetCookie().filter((cookie) => cookie.includes('session_token'));
    expect(sessionCookies).toHaveLength(1);
    expect(sessionCookies[0]).not.toMatch(/domain=/i);

    const onCustomerHost = await signIn(CUSTOMER_HOST);

    expect(onCustomerHost.callback.status).toBe(302);
    expect(onCustomerHost.callback.headers.get('location')).toBe(`https://${CUSTOMER_HOST}/`);
    expect(tables.session?.at(-1)).toMatchObject({ staffHost: false });
  });

  it('refuses a client write of the stamp', async () => {
    const customer = await signIn(CUSTOMER_HOST);
    const customerRow = tables.session?.at(-1);
    const staff = await signIn(STAFF_HOST);
    const staffRow = tables.session?.at(-1);

    const raise = await post(CUSTOMER_HOST, '/update-session', { staffHost: true }, { cookie: customer.cookie });
    const lower = await post(STAFF_HOST, '/update-session', { staffHost: false }, { cookie: staff.cookie });

    expect(raise.status).toBe(400);
    expect(customerRow).toMatchObject({ staffHost: false });
    expect(lower.status).toBe(400);
    expect(staffRow).toMatchObject({ staffHost: true });
  });

  it('resolves a server call that has no Host header', async () => {
    const { cookie } = await signIn(STAFF_HOST);

    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });

    expect(session?.session).toMatchObject({ staffHost: true });
    await expect(auth.api.ok()).resolves.toEqual({ ok: true });
  });
});

describe('createAuthClient with no staff hostname', () => {
  it('changes no base URL option when no staff hostname is given', () => {
    const plain = createAuthClient({ prismaClient: buildDatabase(emptyTables()) });

    expect(plain.options.baseURL).toBeUndefined();
    expect(plain.options.advanced?.trustedProxyHeaders).toBe(false);
  });
});
