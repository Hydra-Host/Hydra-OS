// HYDRAOS_DEFAULT_ENV and HYDRAOS_BRIDGE win over their BROKKR_ fallbacks; DEFAULT_CONFIG reads both at module load.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const NAMES = ['HYDRAOS_DEFAULT_ENV', 'BROKKR_DEFAULT_ENV', 'HYDRAOS_BRIDGE', 'BROKKR_BRIDGE'];

let warn: ReturnType<typeof vi.spyOn>;

async function loadEnv(env: Record<string, string>) {
  for (const name of NAMES) vi.stubEnv(name, undefined);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.resetModules();
  return import('../env.js');
}

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('default environment', () => {
  it.each([
    ['HYDRAOS_DEFAULT_ENV', { HYDRAOS_DEFAULT_ENV: 'stg' }, 'stg', 0],
    ['BROKKR_DEFAULT_ENV, with one notice', { BROKKR_DEFAULT_ENV: 'stg' }, 'stg', 1],
    ['HYDRAOS_DEFAULT_ENV over BROKKR_DEFAULT_ENV', { HYDRAOS_DEFAULT_ENV: 'vm', BROKKR_DEFAULT_ENV: 'stg' }, 'vm', 0],
    ['neither', {}, 'local', 0],
  ])('comes from %s', async (_case, env, expected, notices) => {
    const { getActiveEnv } = await loadEnv(env);

    expect(getActiveEnv()).toBe(expected);
    expect(warn).toHaveBeenCalledTimes(notices);
  });
});

describe('bridge mode', () => {
  it.each([
    ['HYDRAOS_BRIDGE', { HYDRAOS_BRIDGE: '1' }, 'bridge', 0],
    ['BROKKR_BRIDGE, with one notice', { BROKKR_BRIDGE: '1' }, 'bridge', 1],
    ['HYDRAOS_BRIDGE over BROKKR_BRIDGE', { HYDRAOS_BRIDGE: '0', BROKKR_BRIDGE: '1' }, 'http', 0],
  ])('comes from %s', async (_case, env, expected, notices) => {
    const { getConnectionMode } = await loadEnv(env);

    expect(getConnectionMode()).toBe(expected);
    expect(warn).toHaveBeenCalledTimes(notices);
  });
});
