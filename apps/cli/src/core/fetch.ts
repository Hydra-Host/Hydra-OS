import { cliName } from '@repo/cli-core/cli-name';
import { hubFetch } from '@repo/cli-core/hub-redirect';
import { getApiUrl, getConnectionMode, getEnvApiKey, getProcessApiKey } from '../config/env.js';
import { getSession } from '../config/store.js';

export type Credential = { apiKey: string } | { cookie: string };

// Same priority as getAuthenticatedMcpClient so raw-fetch callers act as the
// same identity: HYDRAOS_API_KEY > session apiKey > session cookie > config env key.
export function findCredential(): Credential | null {
  const processApiKey = getProcessApiKey();
  if (processApiKey) return { apiKey: processApiKey };

  const session = getSession();

  if (session?.apiKey) return { apiKey: session.apiKey };
  if (session?.cookie) return { cookie: session.cookie };

  const configApiKey = getEnvApiKey();
  if (configApiKey) return { apiKey: configApiKey };

  return null;
}

export function resolveCredential(): Credential {
  const credential = findCredential();
  if (!credential) throw new Error(`Not logged in. Run: ${cliName()} login`);
  return credential;
}

// An explicit cookie wins: login passes one before the session is saved.
function resolveAuthHeaders(url: string, cookie?: string): Record<string, string> {
  const credential = cookie ? { cookie } : resolveCredential();
  if ('apiKey' in credential) return { Origin: url, 'x-api-key': credential.apiKey };
  return { Origin: url, cookie: credential.cookie };
}

// @SessionOnly endpoints reject x-api-key: prefer the stored cookie, fall back to resolveCredential without one.
export function authedSessionFetch(path: string): Promise<Response> {
  return authedFetch(path, undefined, getSession()?.cookie);
}

export function authedSessionFetchWithBody(path: string, method: string, body: unknown): Promise<Response> {
  return authedFetchWithBody(path, method, body, getSession()?.cookie);
}

// baseUrl/cookie override the stored session for auth functions that run
// before a session is saved (e.g. getSession after login).
export function authedFetch(path: string, baseUrl?: string, cookie?: string): Promise<Response> {
  if (getConnectionMode() === 'bridge') {
    return fetch(path, { credentials: 'include' });
  }

  const url = baseUrl ?? getApiUrl();
  return hubFetch({ url: `${url}${path}`, method: 'GET', headers: resolveAuthHeaders(url, cookie) });
}

export function authedFetchWithBody(path: string, method: string, body: unknown, cookie?: string): Promise<Response> {
  if (getConnectionMode() === 'bridge') {
    return fetch(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(body),
    });
  }

  const baseUrl = getApiUrl();
  const headers = resolveAuthHeaders(baseUrl, cookie);
  headers['Content-Type'] = 'application/json';

  return hubFetch({ url: `${baseUrl}${path}`, method, headers, body: JSON.stringify(body) });
}
