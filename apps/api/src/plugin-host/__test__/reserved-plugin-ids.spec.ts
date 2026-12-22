// Each first path segment that a host route owns under /plugins/ is refused as a plugin id.
import { hydraosPackageMetaSchema } from '@hydrahost/plugin-sdk';
import { API_PREFIX, contract } from '@repo/api-client';
import { describe, expect, it } from 'vitest';

const PLUGINS_PREFIX = `${API_PREFIX}/plugins/`;

function hostSegments(): string[] {
  const paths = Object.values(contract).flatMap((route) =>
    'path' in route && typeof route.path === 'string' && route.path.startsWith(PLUGINS_PREFIX) ? [route.path] : [],
  );
  return [...new Set(paths.map((path) => path.slice(PLUGINS_PREFIX.length).split('/')[0] ?? ''))].sort();
}

describe('reserved plugin ids', () => {
  it('finds the host routes under the plugins prefix', () => {
    expect(hostSegments()).toEqual(expect.arrayContaining(['enabled', 'host-context', 'status']));
  });

  it.each(hostSegments())('refuses the plugin id %s', (segment) => {
    expect(hydraosPackageMetaSchema.safeParse({ id: segment }).success).toBe(false);
  });
});
