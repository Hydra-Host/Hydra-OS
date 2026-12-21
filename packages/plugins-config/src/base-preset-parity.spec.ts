// proves the build layers, the dev stack and the managed package name the same base presets as the alias
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { INTERNAL_BOSS_PRESET, RECOMMENDED_PRESET } from './edition-env.js';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const at = (path: string) => new URL(path, `file://${root}`).pathname;

const PUBLIC_FILES = ['apps/api/Dockerfile', 'devenv/modules/hub.nix'];
const PRIVATE_FILES = ['apps/admin-api/Dockerfile', '.gitlab/ci/oss.yml'].filter((path) => existsSync(at(path)));
const BOSS_PRESET_FILE = 'packages/managed-edition/src/hydraos-preset-boss.json';
const ManagedPackage = z.object({ name: z.string(), exports: z.record(z.unknown()) });

describe('base preset name', () => {
  it.each([...PUBLIC_FILES, ...PRIVATE_FILES])('%s names the recommended preset', (path) => {
    expect(readFileSync(at(path), 'utf8')).toContain(RECOMMENDED_PRESET);
  });

  it('hub.nix names the internal BOSS preset behind a test for its file', () => {
    const nix = readFileSync(at('devenv/modules/hub.nix'), 'utf8');

    expect(nix).toContain(`"${INTERNAL_BOSS_PRESET}"`);
    expect(nix).toContain(`builtins.pathExists ../../${BOSS_PRESET_FILE}`);
  });

  it.skipIf(!existsSync(at(BOSS_PRESET_FILE)))('the managed package exports the internal BOSS preset', () => {
    const pkg = ManagedPackage.parse(JSON.parse(readFileSync(at('packages/managed-edition/package.json'), 'utf8')));

    expect(`${pkg.name}/preset-boss`).toBe(INTERNAL_BOSS_PRESET);
    expect(pkg.exports['./preset-boss']).toBe(`./${BOSS_PRESET_FILE.replace('packages/managed-edition/', '')}`);
  });
});
