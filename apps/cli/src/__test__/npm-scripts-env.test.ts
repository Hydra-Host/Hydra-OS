// The npm scripts read each HYDRAOS_ name first and its BROKKR_ fallback second. Both run on scratch folders (a
// temporary HOME for postinstall, a copy for publish-prepare), so the test never writes the real ones.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const cliRoot = fileURLToPath(new URL('../..', import.meta.url));
const tsxLoader = pathToFileURL(createRequire(join(cliRoot, 'package.json')).resolve('tsx')).href;
const NAMES = [
  'CI',
  'HYDRAOS_SKIP_POSTINSTALL',
  'BROKKR_SKIP_POSTINSTALL',
  'HYDRAOS_CLI_REPOSITORY_URL',
  'BROKKR_CLI_REPOSITORY_URL',
  'HYDRAOS_CLI_BUGS_URL',
  'BROKKR_CLI_BUGS_URL',
];

function runNode(args: string[], cwd: string, env: Record<string, string>) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !NAMES.includes(name)));
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: { ...base, ...env }, timeout: 30_000 });
}

describe('postinstall.mjs', () => {
  const home = mkdtempSync(join(tmpdir(), 'hydraos-postinstall-home-'));

  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it.each([
    ['HYDRAOS_SKIP_POSTINSTALL', { HYDRAOS_SKIP_POSTINSTALL: '1' }, '(HYDRAOS_SKIP_POSTINSTALL is set)'],
    [
      'BROKKR_SKIP_POSTINSTALL',
      { BROKKR_SKIP_POSTINSTALL: '1' },
      '(BROKKR_SKIP_POSTINSTALL is set; HYDRAOS_SKIP_POSTINSTALL is its new name)',
    ],
    [
      'HYDRAOS_SKIP_POSTINSTALL over BROKKR_SKIP_POSTINSTALL',
      { HYDRAOS_SKIP_POSTINSTALL: '1', BROKKR_SKIP_POSTINSTALL: '1' },
      '(HYDRAOS_SKIP_POSTINSTALL is set)',
    ],
  ])('skips on %s', (_case, env, reason) => {
    const result = runNode(['postinstall.mjs'], cliRoot, { HOME: home, ...env });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`skipping tab-completion auto-install ${reason}`);
  });
});

describe('publish-prepare.mjs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hydraos-publish-prepare-'));
  for (const file of ['publish-prepare.mjs', 'package.json', 'README.npm.md', 'LICENSE']) {
    copyFileSync(join(cliRoot, file), join(dir, file));
  }
  symlinkSync(join(cliRoot, 'node_modules'), join(dir, 'node_modules'));

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function prepare(env: Record<string, string>) {
    const result = runNode(['--import', tsxLoader, 'publish-prepare.mjs'], dir, env);
    expect(result.status).toBe(0);
    const pkg: { repository: { url: string }; bugs: { url: string } } = JSON.parse(
      readFileSync(join(dir, 'npm-package', 'package.json'), 'utf8'),
    );
    return { repository: pkg.repository.url, bugs: pkg.bugs.url, stderr: result.stderr };
  }

  it('reads the new names', () => {
    expect(prepare({ HYDRAOS_CLI_REPOSITORY_URL: 'new-repo', HYDRAOS_CLI_BUGS_URL: 'new-bugs' })).toEqual({
      repository: 'new-repo',
      bugs: 'new-bugs',
      stderr: '',
    });
  });

  it('falls back to the old names, with one notice each', () => {
    const { repository, bugs, stderr } = prepare({
      BROKKR_CLI_REPOSITORY_URL: 'old-repo',
      BROKKR_CLI_BUGS_URL: 'old-bugs',
    });

    expect({ repository, bugs }).toEqual({ repository: 'old-repo', bugs: 'old-bugs' });
    expect(stderr.trim().split('\n')).toEqual([
      'BROKKR_CLI_REPOSITORY_URL is an old name that still works; set HYDRAOS_CLI_REPOSITORY_URL instead.',
      'BROKKR_CLI_BUGS_URL is an old name that still works; set HYDRAOS_CLI_BUGS_URL instead.',
    ]);
  });

  it('prefers the new names when both are set', () => {
    expect(
      prepare({
        HYDRAOS_CLI_REPOSITORY_URL: 'new-repo',
        BROKKR_CLI_REPOSITORY_URL: 'old-repo',
        HYDRAOS_CLI_BUGS_URL: 'new-bugs',
        BROKKR_CLI_BUGS_URL: 'old-bugs',
      }),
    ).toEqual({ repository: 'new-repo', bugs: 'new-bugs', stderr: '' });
  });
});
