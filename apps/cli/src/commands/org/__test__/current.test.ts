// Proves `org current` resolves live through an API-key credential (env key, session key) over the
// stored org file, exits 1 on a rejected key, and keeps cookie sessions on the stored org file.
import { Command } from 'commander';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const API_URL = 'https://hydraos.test';
const ENV_KEY = 'brk_env_key';
const KEY_ORG = { id: 'org-key', name: 'Hydra Host', tenantType: 'SupplyCustomer', role: null };
const STALE_ORG = { id: 'org-stale', name: 'Stale Org', tenantType: 'DemandCustomer', role: 'Owner' };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function fakeApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const { pathname } = new URL(input instanceof Request ? input.url : input);
  if (pathname !== '/api/v1/organizations/active') return new Response('not found', { status: 404 });
  if (new Headers(init?.headers).get('x-api-key') !== ENV_KEY) return jsonResponse({ message: 'Unauthorized' }, 401);
  return jsonResponse({ id: KEY_ORG.id, name: KEY_ORG.name, tenantType: KEY_ORG.tenantType });
}

describe('hydraos org current', () => {
  let home: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  function configFile(name: string, body: unknown): void {
    writeFileSync(join(home, '.config', 'hydraos', name), JSON.stringify(body));
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'hydraos-org-current-'));
    mkdirSync(join(home, '.config', 'hydraos'), { recursive: true });
    configFile('config.json', { activeEnv: 'spec', environments: { spec: { apiUrl: API_URL } } });
    vi.stubEnv('HOME', home);
    vi.stubEnv('BROKKR_BRIDGE', undefined);
    vi.stubEnv('HYDRAOS_API_KEY', undefined);
    fetchMock = vi.fn(fakeApi);
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  async function runCurrentJson(): Promise<{ output: unknown; stderr: string; exitCode: number | undefined }> {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let exitCode: number | undefined;
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      exitCode = Number(code ?? 0);
      throw new Error(`process.exit(${code})`);
    });

    const { registerOrgCurrentCommand } = await import('../current.js');
    const program = new Command();
    registerOrgCurrentCommand(program);
    await program.parseAsync(['current', '--json'], { from: 'user' }).catch(() => {});

    return {
      output: lines.length ? JSON.parse(lines.join('\n')) : undefined,
      stderr: stderr.mock.calls.map(([chunk]) => String(chunk)).join(''),
      exitCode,
    };
  }

  it('reports the org bound to HYDRAOS_API_KEY when no org file exists', async () => {
    vi.stubEnv('HYDRAOS_API_KEY', ENV_KEY);

    const { output, exitCode } = await runCurrentJson();

    expect(exitCode).toBeUndefined();
    expect(output).toEqual(KEY_ORG);
  });

  it('reports the org bound to HYDRAOS_API_KEY over a stale stored org', async () => {
    vi.stubEnv('HYDRAOS_API_KEY', ENV_KEY);
    configFile('org-spec.json', STALE_ORG);

    const { output, exitCode } = await runCurrentJson();

    expect(exitCode).toBeUndefined();
    expect(output).toEqual(KEY_ORG);
  });

  it('reports the org bound to a `login --api-key` session over a stale stored org', async () => {
    configFile('session-spec.json', { cookie: '', apiKey: ENV_KEY, email: '(api-key)', userId: '' });
    configFile('org-spec.json', STALE_ORG);

    const { output, exitCode } = await runCurrentJson();

    expect(exitCode).toBeUndefined();
    expect(output).toEqual(KEY_ORG);
  });

  it('exits 1 without reporting an org when the API key is rejected', async () => {
    vi.stubEnv('HYDRAOS_API_KEY', 'brk_revoked');
    configFile('org-spec.json', STALE_ORG);

    const { output, exitCode } = await runCurrentJson();

    expect(exitCode).toBe(1);
    expect(output).toBeUndefined();
  });

  it('exits 1 without blaming the API key when the hub redirects to another address', async () => {
    vi.stubEnv('HYDRAOS_API_KEY', ENV_KEY);
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'https://login.example.net/' } }),
    );

    const { output, stderr, exitCode } = await runCurrentJson();

    expect(exitCode).toBe(1);
    expect(output).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.error)).not.toHaveBeenCalled();
    expect(stderr).toContain('redirected to another address (https://login.example.net)');
    expect(stderr).not.toMatch(/API key invalid|Session expired|login --api-key/);
  });

  it('reports the stored org for a cookie session without calling the API', async () => {
    configFile('session-spec.json', { cookie: 'better-auth.session_token=s', email: 'user@test', userId: 'user-1' });
    configFile('org-spec.json', STALE_ORG);

    const { output, exitCode } = await runCurrentJson();

    expect(exitCode).toBeUndefined();
    expect(output).toEqual(STALE_ORG);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
