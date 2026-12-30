import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const srcDir = join(pkgRoot, 'src');
const cacheDir = join(pkgRoot, 'node_modules', '.cache', 'dist-loads');
const outDir = join(cacheDir, 'dist');
const tsc = join(dirname(createRequire(import.meta.url).resolve('@typescript/native/package.json')), 'bin', 'tsc');

describe('built dist', () => {
  it('uses an explicit extension on every relative import', () => {
    const files = readdirSync(srcDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
    for (const file of files) {
      const source = readFileSync(join(srcDir, file), 'utf8');
      const bare = [...source.matchAll(/from '(\.\.?\/[^']*)'/g)]
        .map((m) => m[1])
        .filter((specifier) => !/\.[cm]?js$/.test(specifier));
      expect(bare, file).toEqual([]);
    }
  });

  it('loads through require() from CommonJS', () => {
    execFileSync(process.execPath, [join(pkgRoot, 'scripts', 'generate-optional-frontend.mjs')], { stdio: 'pipe' });
    rmSync(cacheDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    copyFileSync(join(pkgRoot, 'package.json'), join(cacheDir, 'package.json'));
    execFileSync(
      process.execPath,
      [tsc, '-p', join(pkgRoot, 'tsconfig.build.json'), '--outDir', outDir, '--noCheck', '--incremental', 'false'],
      { stdio: 'pipe' },
    );
    const script = `require(${JSON.stringify(join(outDir, 'index.js'))}); process.stdout.write('loaded');`;
    const env: NodeJS.ProcessEnv = { ...process.env, HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED: 'false' };
    delete env.HYDRAOS_CONFIG;
    const out = execFileSync(process.execPath, ['-e', script], { stdio: 'pipe', cwd: tmpdir(), env }).toString();
    expect(out.endsWith('loaded')).toBe(true);
  }, 60_000);
});
