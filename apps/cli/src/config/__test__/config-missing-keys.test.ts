// A hand-written config.json that parses but lacks keys the CLI's own writer always includes must not
// crash startup: every command reads it before commander runs, including `env use`, which repairs it.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = mkdtempSync(join(tmpdir(), 'hydraos-cli-missing-keys-'));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => home, default: { ...actual, homedir: () => home } };
});

const originalDefaultEnv = process.env.BROKKR_DEFAULT_ENV;
process.env.BROKKR_DEFAULT_ENV = 'brokkr';
const {
  getApiUrl,
  getConnectionMode,
  getEnvApiKey,
  invalidateConfigCache,
  listEnvironments,
  setActiveEnv,
  setEnvApiKey,
} = await import('../env.js');

const configDir = join(home, '.config', 'hydraos');
const configFile = join(configDir, 'config.json');
const WARNING = '  Warning: config file corrupted, using defaults. Run: hydraos env use <env>';

function writeConfig(contents: string): void {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(configFile, contents);
}

describe('getConfig with a parseable config missing required keys', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    delete process.env['BROKKR_BRIDGE'];
    rmSync(join(home, '.config'), { recursive: true, force: true });
    invalidateConfigCache();
    warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    if (originalDefaultEnv === undefined) delete process.env.BROKKR_DEFAULT_ENV;
    else process.env.BROKKR_DEFAULT_ENV = originalDefaultEnv;
    rmSync(home, { recursive: true, force: true });
  });

  it('fills in the default environments when only activeEnv is set, keeping the chosen env', () => {
    writeConfig('{"activeEnv":"local"}');

    expect(getConnectionMode()).toBe('http');
    expect(getApiUrl()).toBe('http://localhost:3000');
    expect(listEnvironments().map((e) => e.name)).toEqual(['local', 'brokkr', 'vm']);
    expect(listEnvironments().find((e) => e.active)?.name).toBe('local');
    expect(warn).toHaveBeenCalledWith(WARNING);
  });

  it('lets `env use` switch away from a config that lacked environments', () => {
    writeConfig('{"activeEnv":"local"}');

    setActiveEnv('brokkr');
    invalidateConfigCache();

    expect(getApiUrl()).toBe('https://brokkr.hydrahost.com');
  });

  it('falls back to the default activeEnv when it is missing, keeping the configured environments', () => {
    writeConfig('{"environments":{"brokkr":{"apiUrl":"https://custom.example"}}}');

    expect(getApiUrl()).toBe('https://custom.example');
    expect(warn).toHaveBeenCalledWith(WARNING);
  });

  it('replaces a non-object environments value with the defaults', () => {
    writeConfig('{"activeEnv":"local","environments":"local"}');

    expect(getConnectionMode()).toBe('http');
    expect(getApiUrl()).toBe('http://localhost:3000');
    expect(warn).toHaveBeenCalledWith(WARNING);
  });

  it('drops only a malformed profile, so `env use` never persists the loss of valid custom profiles', () => {
    writeConfig(
      '{"activeEnv":"staging","environments":{"staging":{"apiUrl":"https://staging.example"},"broken":{"apiUrl":3000}}}',
    );

    expect(listEnvironments().map((e) => e.name)).toEqual(['staging']);
    expect(warn).toHaveBeenCalledWith(WARNING);

    setActiveEnv('staging');
    const saved: unknown = JSON.parse(readFileSync(configFile, 'utf-8'));

    expect(saved).toMatchObject({ environments: { staging: { apiUrl: 'https://staging.example' } } });
  });

  it('does not warn for a complete config', () => {
    writeConfig('{"activeEnv":"local","environments":{"local":{"apiUrl":"http://localhost:3000"}}}');

    expect(getApiUrl()).toBe('http://localhost:3000');
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not leak an api key saved on a repaired config into the shared defaults', () => {
    writeConfig('{"activeEnv":"local"}');
    setEnvApiKey('brk_secret');

    rmSync(join(home, '.config'), { recursive: true, force: true });
    invalidateConfigCache();
    setActiveEnv('local');

    expect(getEnvApiKey()).toBeUndefined();
  });
});
