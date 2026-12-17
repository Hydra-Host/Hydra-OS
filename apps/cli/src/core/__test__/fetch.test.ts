import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const API_URL = 'https://hydraos.test';
const ENV_KEY = 'brk_env_key';
const SESSION_KEY = 'brk_session_key';
const CONFIG_KEY = 'brk_config_key';

describe('authedFetch credential resolution', () => {
  let home: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'hydraos-cli-'));
    mkdirSync(join(home, '.config', 'hydraos'), { recursive: true });
    writeFileSync(
      join(home, '.config', 'hydraos', 'config.json'),
      JSON.stringify({ activeEnv: 'spec', environments: { spec: { apiUrl: API_URL } } }),
    );
    vi.stubEnv('HOME', home);
    vi.stubEnv('BROKKR_BRIDGE', undefined);
    vi.stubEnv('HYDRAOS_API_KEY', undefined);
    fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function writeCookieSession(): void {
    writeFileSync(
      join(home, '.config', 'hydraos', 'session-spec.json'),
      JSON.stringify({
        cookie: 'better-auth.session_token=stored',
        email: 'user@example.com',
        userId: 'user-1',
        environment: 'spec',
        storedAt: '2026-01-01T00:00:00.000Z',
      }),
    );
  }

  function sentHeaders(): unknown {
    const init: unknown = fetchMock.mock.calls[0]?.[1];
    return init && typeof init === 'object' && 'headers' in init ? init.headers : undefined;
  }

  it('sends HYDRAOS_API_KEY when there is no session file and no config apiKey', async () => {
    vi.stubEnv('HYDRAOS_API_KEY', ENV_KEY);
    const { authedFetch } = await import('../fetch.js');

    await authedFetch('/api/v1/organizations');

    expect(fetchMock).toHaveBeenCalledWith(`${API_URL}/api/v1/organizations`, expect.anything());
    expect(sentHeaders()).toEqual({ Origin: API_URL, 'x-api-key': ENV_KEY });
  });

  it('prefers HYDRAOS_API_KEY over a stored session cookie, as the MCP client does', async () => {
    vi.stubEnv('HYDRAOS_API_KEY', ENV_KEY);
    writeCookieSession();
    const { authedFetch } = await import('../fetch.js');

    await authedFetch('/api/v1/organizations');

    expect(sentHeaders()).toEqual({ Origin: API_URL, 'x-api-key': ENV_KEY });
  });

  function writeConfigApiKey(): void {
    writeFileSync(
      join(home, '.config', 'hydraos', 'config.json'),
      JSON.stringify({ activeEnv: 'spec', environments: { spec: { apiUrl: API_URL, apiKey: CONFIG_KEY } } }),
    );
  }

  it('prefers a session API key over the session cookie', async () => {
    writeFileSync(
      join(home, '.config', 'hydraos', 'session-spec.json'),
      JSON.stringify({
        cookie: 'better-auth.session_token=stored',
        apiKey: SESSION_KEY,
        email: '(api-key)',
        userId: '',
      }),
    );
    const { authedFetch, findCredential } = await import('../fetch.js');

    expect(findCredential()).toEqual({ apiKey: SESSION_KEY });
    await authedFetch('/api/v1/organizations');

    expect(sentHeaders()).toEqual({ Origin: API_URL, 'x-api-key': SESSION_KEY });
  });

  it('falls back to the config apiKey when there is no session', async () => {
    writeConfigApiKey();
    const { authedFetch, findCredential } = await import('../fetch.js');

    expect(findCredential()).toEqual({ apiKey: CONFIG_KEY });
    await authedFetch('/api/v1/organizations');

    expect(sentHeaders()).toEqual({ Origin: API_URL, 'x-api-key': CONFIG_KEY });
  });

  it('sends the session cookie over a config apiKey', async () => {
    writeConfigApiKey();
    writeCookieSession();
    const { authedFetch, findCredential } = await import('../fetch.js');

    expect(findCredential()).toEqual({ cookie: 'better-auth.session_token=stored' });
    await authedFetch('/api/v1/organizations');

    expect(sentHeaders()).toEqual({ Origin: API_URL, cookie: 'better-auth.session_token=stored' });
  });

  it('throws the login hint when there is no credential', async () => {
    const { authedFetch, findCredential } = await import('../fetch.js');

    expect(findCredential()).toBeNull();
    expect(() => authedFetch('/api/v1/organizations')).toThrow('Not logged in. Run: hydraos login');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still lets an explicit cookie win, for login before the session is saved', async () => {
    vi.stubEnv('HYDRAOS_API_KEY', ENV_KEY);
    const { authedFetch } = await import('../fetch.js');

    await authedFetch('/api/v1/auth/get-session', API_URL, 'better-auth.session_token=fresh');

    expect(sentHeaders()).toEqual({ Origin: API_URL, cookie: 'better-auth.session_token=fresh' });
  });

  describe('session-only endpoints (authedSessionFetch / authedSessionFetchWithBody)', () => {
    it('sends the stored cookie and no x-api-key even with HYDRAOS_API_KEY set and a cookie session', async () => {
      vi.stubEnv('HYDRAOS_API_KEY', ENV_KEY);
      writeCookieSession();
      const { authedSessionFetch } = await import('../fetch.js');

      await authedSessionFetch('/api/v1/organizations');

      expect(sentHeaders()).toEqual({ Origin: API_URL, cookie: 'better-auth.session_token=stored' });
    });

    it('sends the cookie on the with-body variant too', async () => {
      vi.stubEnv('HYDRAOS_API_KEY', ENV_KEY);
      writeCookieSession();
      const { authedSessionFetchWithBody } = await import('../fetch.js');

      await authedSessionFetchWithBody('/api/v1/organizations/org-1/set-active', 'POST', {});

      expect(sentHeaders()).toEqual({
        Origin: API_URL,
        cookie: 'better-auth.session_token=stored',
        'Content-Type': 'application/json',
      });
    });

    it('falls back to resolveCredential when there is no stored session', async () => {
      vi.stubEnv('HYDRAOS_API_KEY', ENV_KEY);
      const { authedSessionFetch } = await import('../fetch.js');

      await authedSessionFetch('/api/v1/organizations');

      expect(sentHeaders()).toEqual({ Origin: API_URL, 'x-api-key': ENV_KEY });
    });
  });
});
