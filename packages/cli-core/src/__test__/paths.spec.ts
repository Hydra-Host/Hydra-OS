// One-time copy of ~/.config/brokkr into ~/.config/hydraos, run against a scratch HOME per test.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({ unreadablePath: '' }));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]) === fault.unreadablePath) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return fs.readFileSync(...args);
    },
  };
});

const HOSTED_ENV = { activeEnv: 'brokkr' };

let home: string;
const legacyDir = () => join(home, '.config', 'brokkr');
const configDir = () => join(home, '.config', 'hydraos');
const mode = (path: string) => statSync(path).mode & 0o777;

function writeLegacy(name: string, content: string, fileMode = 0o600): void {
  mkdirSync(legacyDir(), { recursive: true, mode: 0o700 });
  writeFileSync(join(legacyDir(), name), content);
  chmodSync(join(legacyDir(), name), fileMode);
}

async function loadPaths() {
  vi.resetModules();
  return import('../paths.js');
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'hydraos-paths-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HYDRAOS_DEFAULT_ENV', undefined);
  vi.stubEnv('BROKKR_DEFAULT_ENV', undefined);
});

afterEach(() => {
  fault.unreadablePath = '';
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('getConfigDir', () => {
  it('copies every file of the legacy folder with private modes and leaves the legacy folder alone', async () => {
    writeLegacy('config.json', JSON.stringify({ ...HOSTED_ENV, environments: {} }));
    writeLegacy('session-stg.json', '{"cookie":"c"}', 0o644);
    writeLegacy('org-stg.json', '{"id":"o"}');
    writeLegacy('admin-session-stg.json', '{"apiKey":"k"}');

    const { getConfigDir, getActiveEnvName } = await loadPaths();

    expect(getConfigDir()).toBe(configDir());
    expect(readdirSync(configDir()).sort()).toEqual([
      'admin-session-stg.json',
      'config.json',
      'org-stg.json',
      'session-stg.json',
    ]);
    expect(mode(configDir())).toBe(0o700);
    for (const name of readdirSync(configDir())) expect(mode(join(configDir(), name))).toBe(0o600);
    expect(readFileSync(join(configDir(), 'session-stg.json'), 'utf-8')).toBe('{"cookie":"c"}');
    expect(mode(join(legacyDir(), 'session-stg.json'))).toBe(0o644);
    expect(readdirSync(legacyDir())).toHaveLength(4);
    expect(getActiveEnvName()).toBe(HOSTED_ENV.activeEnv);
  });

  it('uses the new folder and never creates the legacy one when only the new folder exists', async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(join(configDir(), 'config.json'), JSON.stringify({ activeEnv: 'stg' }));

    const { getConfigDir, getActiveEnvName } = await loadPaths();

    expect(getConfigDir()).toBe(configDir());
    expect(getActiveEnvName()).toBe('stg');
    expect(existsSync(legacyDir())).toBe(false);
  });

  it('ignores the legacy folder when both folders exist', async () => {
    writeLegacy('config.json', JSON.stringify({ activeEnv: 'old' }));
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(join(configDir(), 'config.json'), JSON.stringify({ activeEnv: 'new' }));

    const { getActiveEnvName } = await loadPaths();

    expect(getActiveEnvName()).toBe('new');
    expect(readdirSync(configDir())).toEqual(['config.json']);
  });

  it('creates nothing until ensureConfigDir when neither folder exists', async () => {
    const { getConfigDir, ensureConfigDir } = await loadPaths();

    expect(getConfigDir()).toBe(configDir());
    expect(existsSync(configDir())).toBe(false);

    ensureConfigDir();
    expect(mode(configDir())).toBe(0o700);
    expect(existsSync(legacyDir())).toBe(false);
  });

  it('keeps reading the legacy folder when the copy fails', async () => {
    writeLegacy('config.json', JSON.stringify(HOSTED_ENV));
    writeLegacy('session-stg.json', '{}');
    fault.unreadablePath = join(legacyDir(), 'session-stg.json');
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { getConfigDir, getActiveEnvName } = await loadPaths();

    expect(getConfigDir()).toBe(legacyDir());
    expect(getActiveEnvName()).toBe(HOSTED_ENV.activeEnv);
    expect(readdirSync(join(home, '.config'))).toHaveLength(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`still using ${legacyDir()}`));
  });

  it('copies only regular files, not subfolders or symlinks', async () => {
    writeLegacy('config.json', '{}');
    mkdirSync(join(legacyDir(), 'cache'));
    symlinkSync(join(legacyDir(), 'config.json'), join(legacyDir(), 'link.json'));

    const { getConfigDir } = await loadPaths();

    expect(readdirSync(getConfigDir())).toEqual(['config.json']);
  });
});

describe('validateEnvName', () => {
  it('rejects unsafe names', async () => {
    const { validateEnvName } = await loadPaths();
    expect(validateEnvName('dev-1')).toBe('dev-1');
    expect(() => validateEnvName('../etc')).toThrow();
  });
});

describe('getActiveEnvName', () => {
  it('falls back to local when no config file and an invalid default env', async () => {
    vi.stubEnv('BROKKR_DEFAULT_ENV', 'bad/env');
    const { getActiveEnvName } = await loadPaths();
    expect(getActiveEnvName()).toBe('local');
  });
});

describe('getDefaultEnvName', () => {
  it.each([
    ['HYDRAOS_DEFAULT_ENV', { HYDRAOS_DEFAULT_ENV: 'stg' }, 'stg', 0],
    ['BROKKR_DEFAULT_ENV, with one notice', { BROKKR_DEFAULT_ENV: 'stg' }, 'stg', 1],
    ['HYDRAOS_DEFAULT_ENV over BROKKR_DEFAULT_ENV', { HYDRAOS_DEFAULT_ENV: 'dev', BROKKR_DEFAULT_ENV: 'stg' }, 'dev', 0],
    ['neither', {}, 'local', 0],
  ])('comes from %s', async (_case, env, expected, notices) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { getDefaultEnvName, getActiveEnvName } = await loadPaths();

    expect(getDefaultEnvName()).toBe(expected);
    expect(getActiveEnvName()).toBe(expected);
    expect(warn).toHaveBeenCalledTimes(notices);
  });
});
