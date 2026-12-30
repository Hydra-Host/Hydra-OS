import { collectEnvNames, declaredCapabilities } from '@hydrahost/plugin-sdk';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { AssembledRegistry } from './assemble.js';
import {
  type NamedEnv,
  pluginEnvMatrix,
  secretFieldSnapshot,
  settingsFieldRows,
  snapshotRegistry,
  type SnapshotRow,
  unmarkedSecretNames,
} from './registry-snapshot.js';
import { settingGuardsSecret } from './setting-value-problem.js';

const VALUES: Record<string, Record<string, string>> = {
  'device-monitoring': {
    AIVEN_THANOS_BASE_URL: 'http://thanos-query:10902/api/v1',
    AIVEN_THANOS_USERNAME: '',
    AIVEN_THANOS_PASSWORD: '',
  },
  'hydra-connect': {
    HYDRA_CONNECT_URL: 'https://connect.example.test',
    HYDRA_CONNECT_ENABLED: 'true',
  },
  'netbird-zone-access': {
    NETBIRD_API_URL: 'https://netbird.example.test',
    NETBIRD_API_TOKEN: 'netbird-token',
    NETBIRD_GROUP_BRIDGES: 'Golden Bridges',
    NETBIRD_GROUP_SUPPORT: 'Golden Support',
    NETBIRD_MODE: 'plan',
    NETBIRD_ROUTER_MASQUERADE: 'false',
    HYDRAOS_OPERATOR_ORG_ID: 'admin-org',
  },
  netris: {
    HYDRAOS_PLUGIN_NETRIS_ENABLED: 'true',
    NETRIS_API_URL: 'https://netris.example.test',
    NETRIS_USERNAME: 'golden',
    NETRIS_PASSWORD: 'netris-password',
    HYDRAOS_OPERATOR_ORG_ID: 'admin-org',
  },
  nomad: {
    HYDRAOS_PLUGIN_NOMAD_ENABLED: 'true',
    NOMAD_ADDR: 'https://nomad.example.test:4646',
    NOMAD_TOKEN: 'nomad-token',
    NOMAD_NAMESPACE: 'golden',
    NOMAD_REGION: 'golden-region',
    NOMAD_HTTP_TIMEOUT_MS: '5000',
    NOMAD_SKIP_VERIFY: 'true',
    HYDRAOS_OPERATOR_ORG_ID: 'admin-org',
  },
  'radar-geocoding': {
    RADAR_SECRET_KEY: 'prj_test_sk_golden',
    RADAR_API_URL: 'https://radar.example.test',
  },
  'rediscloud-zone-acl': {
    REDISCLOUD_API_KEY: 'api-key',
    REDISCLOUD_API_SECRET: 'api-secret',
    REDISCLOUD_API_BASE_URL: 'https://rediscloud.example.test/v1',
    REDISCLOUD_SUBSCRIPTION_NAME: 'golden-subscription',
    REDISCLOUD_DATABASE_NAME: 'golden-database',
    REDISCLOUD_MODE: 'plan',
    REDISCLOUD_ZONE_ACL_KEK: 'a'.repeat(64),
    HYDRAOS_OPERATOR_ORG_ID: 'admin-org',
  },
};

const PLAIN_FIELDS_WITH_SECRET_NAMES: readonly string[] = [];

const RECOMMENDED_PRESET = '@hydrahost/preset-recommended';

const ENVIRONMENTS = pluginEnvMatrix(VALUES, []).map((named) => ({
  name: named.name,
  env: { ...named.env, HYDRAOS_BASE_PRESET: RECOMMENDED_PRESET },
}));

const CONTROLLED = [
  ...new Set([
    ...ENVIRONMENTS.flatMap((named) => Object.keys(named.env)),
    'BASE_URL',
    'HYDRAOS_BASE_PRESET',
    ...Object.keys(process.env).filter((name) => name.startsWith('HYDRAOS_PLUGIN_')),
  ]),
];

const PUBLIC_PATHS = fileURLToPath(new URL('../../../.public-paths', import.meta.url));

function publicTreeRequire(real: NodeJS.Require): NodeJS.Require {
  if (!existsSync(PUBLIC_PATHS)) return real;
  const root = dirname(PUBLIC_PATHS);
  const published = readFileSync(PUBLIC_PATHS, 'utf8')
    .split('\n')
    .map((line) => line.trim().replace(/\/+$/, ''))
    .filter((line) => line !== '' && !line.startsWith('#') && !line.startsWith('!'));
  const guard = (request: string): void => {
    const name = /^@hydrahost\/[^/]+/.exec(request)?.[0];
    if (name === undefined) return;
    const dir = relative(root, dirname(real.resolve(`${name}/package.json`)));
    if (published.some((path) => dir === path || dir.startsWith(`${path}/`))) return;
    throw Object.assign(new Error(`Cannot find module '${request}'`), { code: 'MODULE_NOT_FOUND' });
  };
  const resolve = Object.assign(
    (request: string, options?: { paths?: string[] }): string => {
      guard(request);
      return real.resolve(request, options);
    },
    { paths: (request: string) => real.resolve.paths(request) },
  );
  return Object.assign(
    (request: string): unknown => {
      guard(request);
      return real(request);
    },
    { resolve, cache: real.cache, extensions: real.extensions, main: real.main },
  );
}

describe('public registry golden', () => {
  let configDir = '';

  beforeAll(() => {
    configDir = mkdtempSync(join(tmpdir(), 'registry-golden-'));
    writeFileSync(join(configDir, 'hydraos.config.json'), JSON.stringify({ plugins: [] }));
  });

  afterAll(() => {
    rmSync(configDir, { recursive: true, force: true });
  });

  async function withRegistry<T>(named: NamedEnv, read: (registry: AssembledRegistry) => T): Promise<T> {
    for (const name of CONTROLLED) vi.stubEnv(name, named.env[name]);
    vi.stubEnv('HYDRAOS_CONFIG', join(configDir, 'hydraos.config.json'));
    try {
      const { loadPluginsConfig } = await import('./index.js');
      return read(loadPluginsConfig(publicTreeRequire(createRequire(import.meta.url))));
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it('covers every variable of every visible plugin', async () => {
    const visible = await withRegistry({ name: 'none', env: {} }, (registry) => registry.entries);
    const uncovered = visible.flatMap((entry) => {
      const schema = entry.plugin.configSchema;
      const covered = Object.keys(VALUES[entry.plugin.id] ?? {});
      return (schema === undefined ? [] : collectEnvNames(schema))
        .filter((name) => !covered.includes(name))
        .map((name) => `${entry.plugin.id}: ${name}`);
    });

    expect(visible.map((entry) => entry.plugin.id)).toContain('nomad');
    expect(uncovered).toEqual([]);
  });

  it('matches the golden registry for every environment', async () => {
    const golden: Array<{ env: string; plugins: SnapshotRow[] }> = [];
    for (const named of ENVIRONMENTS) {
      golden.push({
        env: named.name,
        plugins: await withRegistry(named, (registry) => snapshotRegistry(registry.entries, registry.capabilities)),
      });
    }

    await expect(`${JSON.stringify(golden, null, 2)}\n`).toMatchFileSnapshot('./__test__/registry-golden.public.json');
  });

  it('marks every settings field with a secret name as secret', async () => {
    const rows = await withRegistry({ name: 'none', env: {} }, (registry) => settingsFieldRows(registry.entries));

    expect(rows.length).toBeGreaterThan(0);
    expect(unmarkedSecretNames(rows, PLAIN_FIELDS_WITH_SECRET_NAMES)).toEqual([]);
    expect(PLAIN_FIELDS_WITH_SECRET_NAMES.filter((name) => !rows.some((row) => row.name === name))).toEqual([]);
    await expect(secretFieldSnapshot(rows)).toMatchFileSnapshot('./__test__/secret-fields.public.json');
  });

  it('guards thanosBaseUrl of device-monitoring, a plain string next to the secret thanosPassword', async () => {
    const guarded = await withRegistry({ name: 'none', env: {} }, (registry) => {
      const schema = registry.entries.find((entry) => entry.plugin.id === 'device-monitoring')?.plugin.configSchema;
      return schema === undefined ? undefined : settingGuardsSecret({ schema, key: 'thanosBaseUrl' });
    });

    expect(guarded).toBe(true);
  });

  it('grants every item each enabled plugin declares and nothing more', async () => {
    for (const named of ENVIRONMENTS) {
      const { entries, grants } = await withRegistry(named, (registry) => registry);
      for (const entry of entries.filter((candidate) => candidate.enabled)) {
        const label = `${named.name} ${entry.plugin.id}`;
        const row = grants.rows.find((candidate) => candidate.pluginId === entry.plugin.id);
        expect([...(row?.granted ?? [])].sort(), label).toEqual([...declaredCapabilities(entry.plugin)].sort());
        expect(Object.values(row?.sources ?? {}), label).toEqual((row?.granted ?? []).map(() => RECOMMENDED_PRESET));
      }
      expect(grants.problems, named.name).toEqual([]);
    }
  });
});
