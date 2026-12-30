// Proves: a production build with no base URL names the auth cookies with the __Host- prefix.
// Setup: NODE_ENV is set before any import, because better-auth reads it once when it loads.
import { afterEach, describe, expect, it, vi } from 'vitest';

const { previousNodeEnv } = vi.hoisted(() => {
  const previous = process.env['NODE_ENV'];
  process.env['NODE_ENV'] = 'production';
  return { previousNodeEnv: previous };
});

import { hostOnlyCookieOptions } from '../host-only-cookies';

afterEach(() => {
  vi.unstubAllEnvs();
  if (previousNodeEnv !== undefined) process.env['NODE_ENV'] = previousNodeEnv;
});

describe('hostOnlyCookieOptions in a production build', () => {
  it('prefixes the cookies when no base URL is set', () => {
    vi.stubEnv('BETTER_AUTH_URL', '');
    expect(hostOnlyCookieOptions({ baseURL: undefined, basePath: '/api/v1/auth' })).toEqual({
      useSecureCookies: false,
      cookiePrefix: '__Host-better-auth',
      defaultCookieAttributes: { secure: true },
    });
  });

  it('keeps the names for an http base URL', () => {
    expect(hostOnlyCookieOptions({ baseURL: 'http://hub.example.test', basePath: '/api/v1/auth' })).toEqual({
      cookiePrefix: 'better-auth',
    });
  });

  it('follows the protocol of a staff hostname base URL', () => {
    const dynamic = (protocol: 'http' | 'https') => ({
      allowedHosts: ['staff.example.test'],
      fallback: 'https://hub.example.test',
      protocol,
    });
    expect(hostOnlyCookieOptions({ baseURL: dynamic('http'), basePath: '/api/v1/auth' })).toEqual({
      cookiePrefix: 'better-auth',
    });
    expect(hostOnlyCookieOptions({ baseURL: dynamic('https'), basePath: '/api/v1/auth' })).toEqual({
      useSecureCookies: false,
      cookiePrefix: '__Host-better-auth',
      defaultCookieAttributes: { secure: true },
    });
  });
});
