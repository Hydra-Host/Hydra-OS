import {
  type CapabilitySource,
  declaredCapabilities,
  isSecretSetting,
  type PluginConfigEntry,
  type PluginManifest,
  settingSchemaSteps,
} from '@hydrahost/plugin-sdk';
import type { z } from 'zod';

import { rootObject } from './assemble.js';
import type { PluginCapabilities } from './resolve-grants.js';

export interface NamedEnv {
  name: string;
  env: Record<string, string>;
}

export interface SnapshotRow {
  id: string;
  enabled: boolean;
  settings?: unknown;
  grants?: string[];
}

type RegistryEntry = PluginConfigEntry<PluginManifest<z.ZodTypeAny | undefined>>;

// a settings key at any depth that matches needs the secret marker on it or above it, or a line in the allowlist
const SECRET_KEY_PATTERN = /secret|token|password|passphrase|credential|private|apikey|key$/i;

export interface SettingsFieldRow {
  name: string;
  secret: boolean;
  secretName: boolean;
}

const PATH_OF_STEP = { value: '.*', item: '[]', same: '' };

// the dotted path of each object key inside the schema, with `[]` for an array item and `*` for a record value.
// The schema of a record or map key names no settings key, and neither does a type that the SDK cannot look into
function nestedKeyPaths(schema: z.ZodTypeAny, path: string): string[] {
  return (settingSchemaSteps(schema) ?? []).flatMap((step) => {
    if (step.kind === 'entryKey') return [];
    if (step.kind !== 'key') return nestedKeyPaths(step.schema, `${path}${PATH_OF_STEP[step.kind]}`);
    const next = `${path}.${step.key}`;
    return [next, ...nestedKeyPaths(step.schema, next)];
  });
}

function lastKey(name: string): string {
  return name.slice(name.lastIndexOf('.') + 1);
}

export function settingsFieldRows(entries: readonly RegistryEntry[]): SettingsFieldRow[] {
  const rows = new Map<string, SettingsFieldRow>();
  for (const entry of entries) {
    const schema = entry.plugin.configSchema;
    const shape = schema === undefined ? undefined : rootObject(schema)?.shape;
    for (const [key, field] of Object.entries<z.ZodTypeAny>(shape ?? {})) {
      const top = `${entry.plugin.id}.${key}`;
      // the hub withholds the whole value of a secret top-level field, so each key inside it is secret too
      const secret = isSecretSetting(field);
      for (const name of [top, ...nestedKeyPaths(field, top)]) {
        rows.set(name, { name, secret, secretName: SECRET_KEY_PATTERN.test(lastKey(name)) });
      }
    }
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function secretFieldSnapshot(rows: readonly SettingsFieldRow[]): string {
  const fields = Object.fromEntries(rows.map((row) => [row.name, row.secret ? 'secret' : 'plain']));
  return `${JSON.stringify(fields, null, 2)}\n`;
}

export function unmarkedSecretNames(rows: readonly SettingsFieldRow[], plain: readonly string[]): string[] {
  return rows.filter((row) => row.secretName && !row.secret && !plain.includes(row.name)).map((row) => row.name);
}

export function pluginEnvMatrix(
  values: Readonly<Record<string, Readonly<Record<string, string>>>>,
  pairs: readonly (readonly [string, string])[],
): NamedEnv[] {
  const envOf = (ids: readonly string[]): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const id of ids) {
      const own = values[id];
      if (own === undefined) throw new Error(`no dummy values for plugin "${id}"`);
      for (const [name, value] of Object.entries(own)) {
        const previous = env[name];
        if (previous !== undefined && previous !== value) {
          throw new Error(`${name} has two dummy values ("${previous}", "${value}"); a shared variable needs one`);
        }
        env[name] = value;
      }
    }
    return env;
  };
  const ids = Object.keys(values).sort();
  return [
    { name: 'none', env: {} },
    { name: 'all', env: envOf(ids) },
    ...ids.map((id) => ({ name: `only:${id}`, env: envOf([id]) })),
    ...pairs.map(([a, b]) => ({ name: `pair:${a}+${b}`, env: envOf([a, b]) })),
  ];
}

export function snapshotRegistry(
  entries: readonly RegistryEntry[],
  capabilities: ReadonlyMap<string, PluginCapabilities>,
): SnapshotRow[] {
  return entries
    .map((entry): SnapshotRow => {
      const { id } = entry.plugin;
      return entry.enabled
        ? { id, enabled: true, settings: parsedSettings(entry), grants: grantedItems(capabilities.get(id)) }
        : { id, enabled: false };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

function parsedSettings(entry: RegistryEntry): unknown {
  const raw: unknown = 'settings' in entry ? entry.settings : undefined;
  const parsed = entry.plugin.configSchema?.safeParse(raw);
  return parsed?.success ? parsed.data : raw;
}

function grantedItems(capabilities: PluginCapabilities | undefined): string[] {
  if (capabilities === undefined) return [];
  // a new field of PluginCapabilities fails to compile here until it names its source
  const sources: Record<keyof PluginCapabilities, CapabilitySource> = {
    gates: { allowedGates: capabilities.gates },
    csp: { csp: capabilities.csp },
    dataAccess: { dataAccess: capabilities.dataAccess ? 'full' : undefined },
    publicRoutes: { routePolicy: { public: capabilities.publicRoutes } },
    staffCsp: { staffCsp: capabilities.staffCsp },
  };
  return Object.values(sources).flatMap((source) => declaredCapabilities(source));
}
