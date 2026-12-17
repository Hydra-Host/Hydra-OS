import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cliRoot = fileURLToPath(new URL('../../..', import.meta.url));
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');

// Vitest's own resolver hides Node ESM link errors: under tsx, @repo/utils' raw-TS barrel loads as CJS
// and its `export *` names never reach a static named import, so only a real `tsx src/index.ts` run catches it.
function runCli(args: string[]) {
  return spawnSync(process.execPath, [tsxCli, 'src/index.ts', ...args], {
    cwd: cliRoot,
    encoding: 'utf8',
    env: { ...process.env, BROKKR_API_URL: 'http://127.0.0.1:9/api/v1', HYDRAOS_API_KEY: 'unused' },
    timeout: 60_000,
  });
}

describe('cli startup under tsx', () => {
  it('links every command module and prints dcim servers:settings help', () => {
    const result = runCli(['dcim', 'servers:settings', '--help']);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Usage: hydraos dcim servers:settings');
  }, 60_000);
});
