import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const home = mkdtempSync(join(tmpdir(), 'hydraos-cli-init-'));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => home, default: { ...actual, homedir: () => home } };
});

// DEFAULT_CONFIG reads BROKKR_DEFAULT_ENV at module load.
const originalDefaultEnv = process.env.BROKKR_DEFAULT_ENV;
process.env.BROKKR_DEFAULT_ENV = 'brokkr';
const { getConnectionMode, initConfigIfNeeded, invalidateConfigCache, listEnvironments } = await import('../env.js');

const configFile = join(home, '.config', 'hydraos', 'config.json');

describe('initConfigIfNeeded', () => {
  beforeEach(() => {
    rmSync(join(home, '.config'), { recursive: true, force: true });
    invalidateConfigCache();
  });

  afterAll(() => {
    if (originalDefaultEnv === undefined) delete process.env.BROKKR_DEFAULT_ENV;
    else process.env.BROKKR_DEFAULT_ENV = originalDefaultEnv;
    rmSync(home, { recursive: true, force: true });
  });

  it('writes config.json on first run even after startup already read the in-memory defaults', () => {
    // program.ts calls getConnectionMode() before the command action runs.
    getConnectionMode();
    expect(existsSync(configFile)).toBe(false);

    initConfigIfNeeded();

    expect(existsSync(configFile)).toBe(true);
    const written: unknown = JSON.parse(readFileSync(configFile, 'utf-8'));
    expect(written).toMatchObject({ activeEnv: 'brokkr' });
    expect(listEnvironments().find((e) => e.active)?.name).toBe('brokkr');
  });

  it('leaves an existing config untouched, so BROKKR_DEFAULT_ENV applies only on first run', () => {
    const existing = '{"activeEnv":"local","environments":{"local":{"apiUrl":"http://localhost:3000"}}}';
    mkdirSync(join(home, '.config', 'hydraos'), { recursive: true });
    writeFileSync(configFile, existing);

    getConnectionMode();
    initConfigIfNeeded();

    expect(readFileSync(configFile, 'utf-8')).toBe(existing);
    expect(listEnvironments().find((e) => e.active)?.name).toBe('local');
  });
});
