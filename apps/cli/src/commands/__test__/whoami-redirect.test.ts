// Proves `whoami` keeps the stored session and blames no credential when the hub redirects to another
// address: the redirect is not requested, the command exits 1 and prints no JSON.
import { Command } from 'commander';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const API_URL = 'https://hydraos.test';

describe('hydraos whoami behind a redirect to another address', () => {
  let home: string;
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

  function sessionFile(): string {
    return join(home, '.config', 'hydraos', 'session-spec.json');
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'hydraos-whoami-'));
    mkdirSync(join(home, '.config', 'hydraos'), { recursive: true });
    writeFileSync(
      join(home, '.config', 'hydraos', 'config.json'),
      JSON.stringify({ activeEnv: 'spec', environments: { spec: { apiUrl: API_URL } } }),
    );
    vi.stubEnv('HOME', home);
    vi.stubEnv('BROKKR_BRIDGE', undefined);
    vi.stubEnv('HYDRAOS_API_KEY', undefined);
    fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 307, headers: { location: 'https://login.example.net/' } }));
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  async function runWhoamiJson(): Promise<{
    printed: unknown[][];
    errors: unknown[][];
    stderr: string;
    exitCode: number | undefined;
  }> {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let exitCode: number | undefined;
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      exitCode = Number(code ?? 0);
      throw new Error(`process.exit(${code})`);
    });

    const { registerAuthCommands } = await import('../auth.js');
    const program = new Command();
    registerAuthCommands(program);
    await program.parseAsync(['whoami', '--json'], { from: 'user' }).catch(() => {});

    return {
      printed: log.mock.calls,
      errors: error.mock.calls,
      stderr: stderr.mock.calls.map(([chunk]) => String(chunk)).join(''),
      exitCode,
    };
  }

  it.each([
    ['an API key session', { cookie: '', apiKey: 'brk_stored', email: '(api-key)', userId: '' }],
    ['a cookie session', { cookie: 'better-auth.session_token=s', email: 'user@test', userId: 'user-1' }],
  ])('keeps %s and exits 1 with no second message', async (_name, session) => {
    writeFileSync(sessionFile(), JSON.stringify(session));

    const { printed, errors, stderr, exitCode } = await runWhoamiJson();

    expect(exitCode).toBe(1);
    expect(printed).toEqual([]);
    expect(errors).toEqual([]);
    expect(stderr).toContain('redirected to another address (https://login.example.net)');
    expect(stderr).not.toMatch(/API key invalid|Session expired|login --api-key/);
    expect(existsSync(sessionFile())).toBe(true);
    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).host)).toEqual(['hydraos.test']);
  });
});
