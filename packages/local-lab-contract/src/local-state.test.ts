import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localDataDir, localStateDir } from './local-state';

function parentWith(...folders: string[]): string {
  const parent = mkdtempSync(join(tmpdir(), 'local-state-'));
  for (const folder of folders) mkdirSync(join(parent, folder));
  return parent;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each([
  ['localStateDir', 'XDG_STATE_HOME', localStateDir],
  ['localDataDir', 'XDG_DATA_HOME', localDataDir],
])('%s', (_name, envVar, resolveDir) => {
  it.each([
    ['neither folder', [], 'hydraos-local'],
    ['only the new folder', ['hydraos-local'], 'hydraos-local'],
    ['only the old folder', ['brokkr-local'], 'brokkr-local'],
    ['both folders', ['hydraos-local', 'brokkr-local'], 'hydraos-local'],
  ])('with %s', (_case, present, expected) => {
    const parent = parentWith(...present);
    vi.stubEnv(envVar, parent);
    expect(resolveDir()).toBe(join(parent, expected));
  });

  it('treats an empty variable as unset', () => {
    const home = parentWith();
    vi.stubEnv('HOME', home);
    vi.stubEnv(envVar, '');
    expect(resolveDir().startsWith(join(home, '.local'))).toBe(true);
  });
});
