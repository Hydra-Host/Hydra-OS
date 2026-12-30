// Proves: the library itself answers 404 for each built-in route that the hub replaces, whatever the path form.
// Setup: the real better-auth handler over an in-memory fake Prisma client.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAuthClient, REPLACED_SSO_MANAGEMENT_PATHS } from '../index';
import { httpEndpointPaths, UNSERVED_SSO_PROTOCOL_PATHS } from '../replaced-built-in-routes';
import { buildDatabase, ORIGIN, type Tables } from './sso-fake-database';

const AUTH = `${ORIGIN}/api/v1/auth`;

function setup() {
  const tables: Tables = { user: [], account: [], session: [], verification: [], member: [], ssoProvider: [] };
  return createAuthClient({ prismaClient: buildDatabase(tables), relaxBreachCheck: true, relaxRateLimit: true });
}

function httpPaths(api: Record<string, { path?: unknown }>, prefix: string): string[] {
  return Object.values(api)
    .map((endpoint) => endpoint.path)
    .filter((path): path is string => typeof path === 'string' && path.startsWith(prefix));
}

beforeEach(() => {
  vi.stubEnv('BETTER_AUTH_SECRET', 'x'.repeat(40));
  vi.stubEnv('BETTER_AUTH_URL', ORIGIN);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the built-in routes that the hub replaces', () => {
  it.each(['/organization/', '/api-key/'])('disables every endpoint under %s', (prefix) => {
    const auth = setup();

    const paths = httpPaths(auth.api, prefix);

    expect(paths.length).toBeGreaterThan(0);
    expect(auth.options.disabledPaths).toEqual(expect.arrayContaining(paths));
  });

  it('disables every sso management route and no sso protocol route', () => {
    const auth = setup();

    expect(auth.options.disabledPaths).toEqual(expect.arrayContaining([...REPLACED_SSO_MANAGEMENT_PATHS]));
    expect(auth.options.disabledPaths).not.toContain('/sign-in/sso');
    expect(auth.options.disabledPaths).not.toContain('/sso/callback');
  });

  it.each([
    ['GET', '/sso/providers'],
    ['POST', '/sso/register'],
    ['GET', '/sso/get-provider'],
    ['POST', '/sso/update-provider'],
    ['POST', '/sso/delete-provider'],
    ['GET', '/organization/list'],
    ['GET', '/api-key/list'],
    ['GET', '/sso/x/../providers'],
    ['GET', '/sso/x/%2e%2e/providers'],
    ['GET', '/sso\\providers'],
    ['POST', '/x/../sso/register'],
    ['GET', '/x/../organization/list'],
    ['GET', '/api-key\\list'],
  ])('answers %s %s with 404', async (method, path) => {
    const auth = setup();

    const response = await auth.handler(new Request(`${AUTH}${path}`, { method, headers: { origin: ORIGIN } }));

    expect(response.status).toBe(404);
  });

  it('still runs each replaced route that the hub calls server-side', async () => {
    const auth = setup();
    const headers = new Headers();
    const provider = { providerId: 'org-1', issuer: 'https://idp.example.test', domain: 'acme.test' };

    await expect(auth.api.registerSSOProvider({ body: provider, headers })).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
    });
    await expect(auth.api.createApiKey({ body: {} })).rejects.toMatchObject({ status: 'UNAUTHORIZED' });
    await expect(auth.api.updateApiKey({ body: { keyId: 'key-1' }, headers })).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
    });
    await expect(auth.api.listApiKeys({ headers })).rejects.toMatchObject({ status: 'UNAUTHORIZED' });
  });

  it('still routes a route that the hub does not replace', async () => {
    const auth = setup();

    const response = await auth.handler(new Request(`${AUTH}/get-session`, { headers: { origin: ORIGIN } }));

    expect(response.status).toBe(200);
  });
});

describe('the routes that the sso plugin registers', () => {
  const SERVED_SSO_PROTOCOL_PATHS = ['/sign-in/sso', '/sso/callback'];

  function registeredSsoPaths(): string[] {
    const plugin = setup().options.plugins.find((candidate) => candidate.id === 'sso');
    if (!plugin || !('endpoints' in plugin)) throw new Error('the auth client has no sso plugin');
    return httpEndpointPaths(plugin);
  }

  it('registers no route outside the replaced list, the unserved list and the served protocol routes', () => {
    const unaccounted = registeredSsoPaths().filter(
      (path) => !REPLACED_SSO_MANAGEMENT_PATHS.includes(path) && !UNSERVED_SSO_PROTOCOL_PATHS.includes(path),
    );

    expect(unaccounted.sort()).toEqual([...SERVED_SSO_PROTOCOL_PATHS].sort());
  });

  it('lists only routes that the sso plugin registers', () => {
    expect(registeredSsoPaths()).toEqual(expect.arrayContaining([...UNSERVED_SSO_PROTOCOL_PATHS]));
  });

  it.each(SERVED_SSO_PROTOCOL_PATHS)('leaves %s open', (path) => {
    expect(setup().options.disabledPaths).not.toContain(path);
    expect(UNSERVED_SSO_PROTOCOL_PATHS).not.toContain(path);
  });

  const FORM = 'application/x-www-form-urlencoded';
  it.each([
    ['GET', '/sso/callback/org-1?code=a&state=b', undefined],
    ['GET', '/sso/saml2/callback/org-1?code=a&state=b', undefined],
    ['POST', '/sso/saml2/callback/org-1', FORM],
    ['POST', '/sso/saml2/sp/acs/org-1', FORM],
    ['GET', '/sso/saml2/sp/metadata', undefined],
    ['POST', '/sso/saml2/sp/slo/org-1', FORM],
    ['GET', '/sso/saml2/sp/slo/org-1', undefined],
    ['POST', '/sso/saml2/logout/org-1', 'application/json'],
    ['GET', '/sso/saml2/logout/org-1', undefined],
  ])('answers %s %s with 404', async (method, path, contentType) => {
    const auth = setup();
    const headers = new Headers({ origin: ORIGIN });
    if (contentType) headers.set('content-type', contentType);

    const response = await auth.handler(
      new Request(`${AUTH}${path}`, {
        method,
        headers,
        ...(method === 'POST' ? { body: contentType === FORM ? 'SAMLResponse=x&RelayState=y' : '{}' } : {}),
      }),
    );

    expect(response.status).toBe(404);
  });

  it('still routes the shared callback to the plugin', async () => {
    const auth = setup();

    const response = await auth.handler(
      new Request(`${AUTH}/sso/callback?code=a&state=b`, { headers: { origin: ORIGIN } }),
    );

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(`${AUTH}/error?error=state_mismatch`);
  });
});
