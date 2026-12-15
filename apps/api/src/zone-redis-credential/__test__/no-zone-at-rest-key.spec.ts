import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// The hub holds ZONE_REDIS_CREDENTIAL_KEY and nothing that opens a zone's BMC or root passwords or SSH keys.
// The pattern matches the env name and its camelCase form without containing either, so this file passes its own scan.
const FORBIDDEN = /zone_?secrets_?at_?rest/i;
const APP_ROOT = join(__dirname, '..', '..', '..');
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'coverage', '.turbo', 'generated']);

function* appFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (!SKIPPED_DIRS.has(name)) yield* appFiles(path);
    } else {
      yield path;
    }
  }
}

describe('apps/api and the zone at-rest key', () => {
  it('has no file that mentions the at-rest key of the zone setup secrets', () => {
    const offenders = [...appFiles(APP_ROOT)]
      .filter((path) => FORBIDDEN.test(readFileSync(path, 'utf8')))
      .map((path) => relative(APP_ROOT, path));
    expect(offenders).toEqual([]);
  });

  it('would catch a mention (the scan itself works)', () => {
    expect(FORBIDDEN.test(`process.env.${['ZONE', 'SECRETS', 'AT', 'REST', 'KEY'].join('_')}`)).toBe(true);
    expect(FORBIDDEN.test(['zone', 'Secrets', 'At', 'Rest', 'Key'].join(''))).toBe(true);
    expect(FORBIDDEN.test('ZONE_REDIS_CREDENTIAL_KEY')).toBe(false);
  });
});
