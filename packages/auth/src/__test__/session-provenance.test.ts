// Proves the session stamp: an SSO callback sets it on the server, a password session has none,
// and no client request writes it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthClient, type SecondaryStorage } from '../index';
import { resolveSessionSsoProviderId, SSO_PROVIDER_CALLBACK_PATHS } from '../session-provenance';
import {
  buildDatabase,
  cookieHeader,
  ORIGIN,
  PROVIDER_ID,
  signInViaSso,
  type Row,
  type Tables,
} from './sso-fake-database';

const claims = { sub: 'idp-subject-1', email: 'ada@acme.test', email_verified: true, name: 'Ada Allowed' };
const noSharedProvider = () => undefined;
const emptyTables = (): Tables => ({ user: [], account: [], session: [], verification: [], member: [], ssoProvider: [] });
const memoryStorage = (store: Map<string, string>): SecondaryStorage => ({
  get: async (key) => store.get(key) ?? null,
  set: async (key, value) => {
    store.set(key, value);
  },
  delete: async (key) => {
    store.delete(key);
  },
});

describe('resolveSessionSsoProviderId', () => {
  it('lists the three per-provider callback routes', () => {
    expect([...SSO_PROVIDER_CALLBACK_PATHS]).toEqual([
      '/sso/callback/:providerId',
      '/sso/saml2/callback/:providerId',
      '/sso/saml2/sp/acs/:providerId',
    ]);
  });

  it('returns null with no request and with no path', () => {
    expect(resolveSessionSsoProviderId(null, noSharedProvider)).toBeNull();
    expect(resolveSessionSsoProviderId(undefined, noSharedProvider)).toBeNull();
    expect(resolveSessionSsoProviderId({ context: {} }, () => 'org-alpha')).toBeNull();
  });

  it('reads the provider of the shared callback from the lookup of that request', () => {
    const authContext = {};
    const lookup = (candidate: object) => (candidate === authContext ? 'org-alpha' : undefined);

    expect(resolveSessionSsoProviderId({ path: '/sso/callback', context: authContext }, lookup)).toBe('org-alpha');
    expect(resolveSessionSsoProviderId({ path: '/sso/callback', context: {} }, lookup)).toBeNull();
  });

  it.each([...SSO_PROVIDER_CALLBACK_PATHS])('reads the path provider on %s', (path) => {
    const at = (params: unknown) => resolveSessionSsoProviderId({ path, params, context: {} }, noSharedProvider);

    expect(at({ providerId: 'org-alpha' })).toBe('org-alpha');
    expect(at({ providerId: '' })).toBeNull();
    expect(at({ providerId: 7 })).toBeNull();
    expect(at(undefined)).toBeNull();
  });

  it('ignores a provider parameter on a route that is not an SSO callback', () => {
    const request = { path: '/sign-in/email', params: { providerId: 'org-alpha' }, context: {} };

    expect(resolveSessionSsoProviderId(request, () => 'org-alpha')).toBeNull();
  });
});

describe('session stamp', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a: stamps the first session of a new user from the shared callback, with no membership', async () => {
    const { callback, tables } = await signInViaSso(claims, { sharedCallback: true });

    expect(callback.status).toBe(302);
    expect(tables['member']).toHaveLength(0);
    expect(tables['session']).toEqual([expect.objectContaining({ ssoProviderId: PROVIDER_ID })]);
  });

  it('b: stamps a session from the per-provider callback', async () => {
    const { tables } = await signInViaSso(claims);

    expect(tables['session']).toEqual([expect.objectContaining({ ssoProviderId: PROVIDER_ID })]);
  });

  it('c: leaves a password session with no stamp', async () => {
    const tables = emptyTables();
    const auth = createAuthClient({
      prismaClient: buildDatabase(tables),
      relaxBreachCheck: true,
      relaxEmailVerification: true,
      relaxRateLimit: true,
    });

    const response = await auth.handler(
      new Request(`${ORIGIN}/api/v1/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({
          email: 'ada@acme.test',
          password: 'a-long-enough-password-1',
          name: 'Ada Lovelace',
          firstName: 'Ada',
          lastName: 'Lovelace',
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(tables['session']).toHaveLength(1);
    expect(tables['session']?.[0]?.['ssoProviderId'] ?? null).toBeNull();
  });

  it('d: drops a stamp that reaches session creation outside an SSO callback', async () => {
    const tables = emptyTables();
    const auth = createAuthClient({ prismaClient: buildDatabase(tables), relaxRateLimit: true });
    const context = await auth.$context;

    await context.internalAdapter.createSession('user-1', false, { ssoProviderId: 'org-forged' });

    expect(tables['session']).toHaveLength(1);
    expect(tables['session']?.[0]?.['ssoProviderId'] ?? null).toBeNull();
  });

  it('e: returns the stamp from get-session and keeps it and the start time over a refresh', async () => {
    const { auth, callback, tables } = await signInViaSso(claims, { sharedCallback: true });
    const [row] = tables['session'] ?? [];
    if (!row) throw new Error('no session row');
    const createdAt = row['createdAt'];
    const shortExpiry = new Date(Date.now() + 60_000);
    row['expiresAt'] = shortExpiry;

    const response = await auth.handler(
      new Request(`${ORIGIN}/api/v1/auth/get-session`, { headers: { cookie: cookieHeader(callback), origin: ORIGIN } }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ session: { ssoProviderId: PROVIDER_ID } });
    expect(row['expiresAt']).not.toEqual(shortExpiry);
    expect(row).toMatchObject({ createdAt, ssoProviderId: PROVIDER_ID });
  });

  it('f: refuses a client write of the stamp through update-session', async () => {
    const { auth, callback, tables } = await signInViaSso(claims, { sharedCallback: true });

    const response = await auth.handler(
      new Request(`${ORIGIN}/api/v1/auth/update-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: cookieHeader(callback), origin: ORIGIN },
        body: JSON.stringify({ ssoProviderId: 'org-forged' }),
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ message: 'ssoProviderId is not allowed to be set' });
    expect(tables['session']).toEqual([expect.objectContaining({ ssoProviderId: PROVIDER_ID })]);
  });

  it('g: keeps the stamp in the session cache over a read, a refused update-session and a refresh', async () => {
    const store = new Map<string, string>();
    const { auth, callback, tables } = await signInViaSso(claims, {
      sharedCallback: true,
      secondaryStorage: memoryStorage(store),
    });
    const [row] = tables['session'] ?? [];
    if (!row) throw new Error('no session row');
    const token = String(row['token']);
    const cached = (): { session: Row } => JSON.parse(store.get(token) ?? 'null');
    const cookie = cookieHeader(callback);
    const getSession = () =>
      auth.handler(new Request(`${ORIGIN}/api/v1/auth/get-session`, { headers: { cookie, origin: ORIGIN } }));
    const { createdAt } = cached().session;

    expect(cached().session).toMatchObject({ ssoProviderId: PROVIDER_ID });
    expect(await (await getSession()).json()).toMatchObject({ session: { ssoProviderId: PROVIDER_ID } });

    const forged = await auth.handler(
      new Request(`${ORIGIN}/api/v1/auth/update-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, origin: ORIGIN },
        body: JSON.stringify({ ssoProviderId: 'org-forged' }),
      }),
    );

    expect(forged.status).toBe(400);
    expect(cached().session).toMatchObject({ ssoProviderId: PROVIDER_ID });
    expect(row).toMatchObject({ ssoProviderId: PROVIDER_ID });

    const shortExpiry = new Date(Date.now() + 60_000).toISOString();
    const entry = cached();
    store.set(token, JSON.stringify({ ...entry, session: { ...entry.session, expiresAt: shortExpiry } }));
    const refreshed = await getSession();

    expect(refreshed.status).toBe(200);
    expect(await refreshed.json()).toMatchObject({ session: { ssoProviderId: PROVIDER_ID } });
    expect(cached().session['expiresAt']).not.toBe(shortExpiry);
    expect(cached().session).toMatchObject({ createdAt, ssoProviderId: PROVIDER_ID });
    expect(row).toMatchObject({ ssoProviderId: PROVIDER_ID });
  });
});
