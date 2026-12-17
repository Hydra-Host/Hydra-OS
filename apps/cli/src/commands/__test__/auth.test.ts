// Proves `hydraos login` never animates the spinner on a TTY reporting zero columns
// (ora's clear() would loop forever there), while a sized TTY still animates.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = mkdtempSync(join(tmpdir(), 'hydraos-cli-home-'));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => home, default: { ...actual, homedir: () => home } };
});

vi.mock('@clack/prompts', () => ({
  intro: vi.fn(),
  cancel: vi.fn(),
  isCancel: () => false,
  text: vi.fn(({ message }: { message: string }) =>
    Promise.resolve(message === '2FA code' ? '123456' : 'you@example.com'),
  ),
  password: vi.fn(() => Promise.resolve('correct-horse')),
  select: vi.fn(() => Promise.resolve('00000000-0000-0000-0000-000000000001')),
}));

const EMAIL = 'you@example.com';
const ORG = {
  id: '00000000-0000-0000-0000-000000000001',
  name: 'BoSS',
  tenantType: 'SupplyCustomer',
  role: 'Owner',
  permissions: ['organization:read'],
};

const { registerAuthCommands, resolveApiKeySource } = await import('../auth.js');
const { saveConfig, invalidateConfigCache } = await import('../../config/env.js');
const { getActiveOrg, invalidateSessionCaches } = await import('../../config/store.js');

describe('resolveApiKeySource', () => {
  it('uses an inline --api-key value and flags it for an argv-exposure warning', () => {
    expect(resolveApiKeySource('secret-key', undefined)).toEqual({
      source: 'argv',
      key: 'secret-key',
      warnArgvExposure: true,
    });
  });

  it('reads HYDRAOS_API_KEY when --api-key has no inline value (no warning)', () => {
    const result = resolveApiKeySource(true, 'env-key');
    expect(result).toEqual({ source: 'env', key: 'env-key' });
    expect('warnArgvExposure' in result).toBe(false);
  });

  it('prefers the inline argv value over the env var', () => {
    expect(resolveApiKeySource('inline-key', 'env-key')).toEqual({
      source: 'argv',
      key: 'inline-key',
      warnArgvExposure: true,
    });
  });

  it('trims whitespace from HYDRAOS_API_KEY and ignores an all-whitespace value', () => {
    expect(resolveApiKeySource(true, '  padded-key  ')).toEqual({ source: 'env', key: 'padded-key' });
    expect(resolveApiKeySource(true, '   ')).toEqual({ source: 'prompt' });
  });

  it('falls back to the interactive prompt when neither argv nor env supplies a key', () => {
    expect(resolveApiKeySource(true, undefined)).toEqual({ source: 'prompt' });
    expect(resolveApiKeySource(undefined, undefined)).toEqual({ source: 'prompt' });
  });
});

const CLEAR_LINE_LIMIT = 1000;

function stubProperty(target: object, key: string, value: unknown): () => void {
  const original = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => {
    if (original) Object.defineProperty(target, key, original);
    else Reflect.deleteProperty(target, key);
  };
}

interface Terminal {
  clearLineCalls: () => number;
  stderr: () => string;
  restore: () => void;
}

function useTerminal(columns: number): Terminal {
  let clearLineCalls = 0;
  let written = '';
  const restores = [
    stubProperty(process.stdin, 'isTTY', false),
    stubProperty(process.stderr, 'isTTY', true),
    stubProperty(process.stderr, 'columns', columns),
    stubProperty(process.stderr, 'cursorTo', () => true),
    stubProperty(process.stderr, 'moveCursor', () => true),
    stubProperty(process.stderr, 'write', (chunk: string) => {
      written += chunk;
      return true;
    }),
    stubProperty(process.stderr, 'clearLine', () => {
      clearLineCalls += 1;
      if (clearLineCalls > CLEAR_LINE_LIMIT) {
        throw new Error(`spinner cleared more than ${CLEAR_LINE_LIMIT} lines`);
      }
      return true;
    }),
  ];
  vi.stubEnv('TERM', 'xterm-256color');
  vi.stubEnv('CI', undefined);
  return {
    clearLineCalls: () => clearLineCalls,
    stderr: () => written,
    restore: () => {
      for (const restore of restores.reverse()) restore();
    },
  };
}

function fakeApi(): typeof fetch {
  const json = (body: unknown, headers?: Record<string, string>): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });

  return vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/auth/sign-in/email')) {
      return Promise.resolve(json({ twoFactorRedirect: true }, { 'set-cookie': 'hydraos.session=pending; Path=/' }));
    }
    if (url.endsWith('/auth/two-factor/verify-totp')) {
      return Promise.resolve(json({}, { 'set-cookie': 'hydraos.session=verified; Path=/' }));
    }
    if (url.includes('/auth/get-session')) {
      return Promise.resolve(json({ user: { id: 'u1', email: EMAIL } }));
    }
    if (url.includes('/set-active')) {
      return Promise.resolve(json({}));
    }
    if (url.includes('/api/v1/organizations?')) {
      return Promise.resolve(json({ data: [ORG], meta: { page: 1, totalPages: 1 } }));
    }
    throw new Error(`unexpected request: ${url}`);
  });
}

async function runLogin(): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerAuthCommands(program);
  await program.parseAsync(['login'], { from: 'user' });
}

describe('hydraos login', () => {
  let terminal: Terminal | undefined;

  beforeEach(() => {
    vi.unstubAllEnvs();
    delete process.env['BROKKR_BRIDGE'];
    delete process.env['HYDRAOS_API_KEY'];
    saveConfig({ activeEnv: 'local', environments: { local: { apiUrl: 'http://localhost:3000' } } });
    invalidateConfigCache();
    invalidateSessionCaches();
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.stubGlobal('fetch', fakeApi());
  });

  afterEach(() => {
    terminal?.restore();
    terminal = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('completes on a zero-column tty with a static spinner line instead of clearing lines forever', async () => {
    terminal = useTerminal(0);

    await runLogin();

    expect(terminal.clearLineCalls()).toBe(0);
    expect(terminal.stderr()).toContain('- Fetching organizations...');
    expect(getActiveOrg()).toMatchObject({ id: ORG.id, name: ORG.name });
  });

  it('still animates the spinner on a terminal that reports a width', async () => {
    terminal = useTerminal(80);

    await runLogin();

    expect(terminal.clearLineCalls()).toBeGreaterThan(0);
    expect(getActiveOrg()).toMatchObject({ id: ORG.id, name: ORG.name });
  });
});
