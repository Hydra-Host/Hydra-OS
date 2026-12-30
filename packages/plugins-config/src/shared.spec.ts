import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { BROWSER_SHARED_PACKAGES, DEPRECATED_SHARED_PACKAGES, SHARED_PACKAGES, SHARED_SCOPES } from './shared.js';

const require = createRequire(import.meta.url);
const hubDependencies = z
  .object({ dependencies: z.record(z.string()) })
  .parse(require('../../../apps/api/package.json')).dependencies;

describe('shared packages', () => {
  it('names every package the hub ships in a shared scope', () => {
    const scoped = Object.keys(hubDependencies).filter((name) => SHARED_SCOPES.some((scope) => name.startsWith(scope)));
    expect(scoped.filter((name) => !SHARED_PACKAGES.includes(name))).toEqual([]);
  });

  it('holds each name once and no @repo package', () => {
    expect(new Set(SHARED_PACKAGES).size).toBe(SHARED_PACKAGES.length);
    expect(SHARED_PACKAGES.filter((name) => name.startsWith('@repo/'))).toEqual([]);
  });

  it('dedupes in the browser only packages from the shared list, and not zod', () => {
    expect(BROWSER_SHARED_PACKAGES.filter((name) => !SHARED_PACKAGES.includes(name))).toEqual([]);
    expect(BROWSER_SHARED_PACKAGES).not.toContain('zod');
  });

  it('ships each deprecated package from the hub until a major release drops it', () => {
    expect(DEPRECATED_SHARED_PACKAGES.filter((name) => !SHARED_PACKAGES.includes(name))).toEqual([]);
    expect(DEPRECATED_SHARED_PACKAGES.filter((name) => !(name in hubDependencies))).toEqual([]);
  });

  it('bans from hub code the packages that are deprecated, and no other', () => {
    expect(hubLintBan().sort()).toEqual([...DEPRECATED_SHARED_PACKAGES].sort());
  });

  it('resolves every server package from plugins-config', () => {
    const server = SHARED_PACKAGES.filter((name) => !BROWSER_SHARED_PACKAGES.includes(name));
    expect(server.filter((name) => !resolves(name))).toEqual([]);
  });
});

const hubLintConfig = z.object({
  rules: z.object({
    'hydraos/no-restricted-syntax': z.tuple([z.string(), z.object({ selector: z.string() })]),
  }),
});

function hubLintBan(): string[] {
  const file = new URL('../../../apps/api/.oxlintrc.json', import.meta.url);
  const { rules } = hubLintConfig.parse(JSON.parse(readFileSync(file, 'utf8')));
  const [, { selector }] = rules['hydraos/no-restricted-syntax'];
  const source = /\[source\.value=\/(.+)\/\]$/.exec(selector)?.[1];
  if (!source) throw new Error('the hub lint config bans no import source');
  const banned = new RegExp(source);
  return [...new Set([...SHARED_PACKAGES, ...Object.keys(hubDependencies)])].filter((name) => banned.test(name));
}

function resolves(name: string): boolean {
  try {
    require.resolve(name);
    return true;
  } catch {
    return false;
  }
}
