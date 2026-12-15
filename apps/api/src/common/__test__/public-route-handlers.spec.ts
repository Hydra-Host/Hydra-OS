// A public route with no handler found in a scan of apps/api source is a documented 404 in the public OpenAPI document.
import { contract } from '@repo/api-client';
import type { AppRoute } from '@ts-rest/core';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ZCTRL_PATH = /^\/api\/v\d+\/(?:zctrls|bridges)(\/|$)/;

const SRC_ROOT = path.resolve(__dirname, '../..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__test__' ? [] : sourceFiles(fullPath);
    if (!entry.name.endsWith('.ts') || /\.(spec|test)\.ts$/.test(entry.name)) return [];
    return [fullPath];
  });
}

const sources = sourceFiles(SRC_ROOT).map((file) => readFileSync(file, 'utf8'));

/** Both forms count: the ts-rest handler and a plain Nest route decorator that names the contract. */
function handledRouteNames(): Set<string> {
  const names = new Set<string>();
  for (const source of sources) {
    for (const match of source.matchAll(/@TsRestHandler\(\s*contract\.(\w+)/g)) names.add(match[1]);
    for (const match of source.matchAll(/@(?:Get|Post|Put|Patch|Delete)\(\s*contract\.(\w+)\.path/g))
      names.add(match[1]);
  }
  return names;
}

const handled = handledRouteNames();

describe('zone controller route handlers', () => {
  const zctrlRoutes: Array<[string, AppRoute]> = [];
  for (const [name, route] of Object.entries<unknown>(contract)) {
    if (typeof route === 'object' && route !== null && ZCTRL_PATH.test((route as AppRoute).path)) {
      zctrlRoutes.push([name, route as AppRoute]);
    }
  }

  it('finds the canonical and the retired zone controller routes in the contract', () => {
    expect(zctrlRoutes.map(([name]) => name).sort()).toEqual([
      'getBridgeById',
      'getBridges',
      'getZctrlById',
      'getZctrlEgress',
      'getZctrls',
      'updateZctrl',
    ]);
  });

  it('mounts every zone controller route the contract publishes', () => {
    const published = zctrlRoutes
      .filter(([, route]) => (route.metadata as { visibility?: string } | undefined)?.visibility === 'public')
      .map(([name]) => name);

    expect(published).toHaveLength(4);
    expect(published.filter((name) => !handled.has(name))).toEqual([]);
  });

  it('mounts both canonical zone controller routes', () => {
    expect(handled.has('getZctrls')).toBe(true);
    expect(handled.has('getZctrlById')).toBe(true);
  });
});
