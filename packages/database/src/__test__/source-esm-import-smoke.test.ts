import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as database from '../index';

const PKG_DIR = fileURLToPath(new URL('../..', import.meta.url));

describe('@repo/database source import in native ESM Node', () => {
  it('exposes every export of the source module', () => {
    const script =
      "const m = await import('@repo/database'); process.stdout.write(Object.keys(m).join(','));";
    const imported = execFileSync('node', ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script], {
      cwd: PKG_DIR,
      encoding: 'utf8',
    }).split(',');
    expect(imported).toContain('EVENT_LOG_RETENTION_FLOOR_DAYS');
    expect(Object.keys(database).filter((key) => !imported.includes(key))).toEqual([]);
  }, 120_000);
});
