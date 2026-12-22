import { DATABASE_LAYER_SPEC, type LoadedHydraosConfig, type PluginManagement } from './hydraos-config.js';

export type PluginStatusReason =
  | 'default-on'
  | 'configured'
  | 'layer-on'
  | 'default-off'
  | 'not-configured'
  | 'layer-off'
  | 'load-failed'
  | 'no-hub-backend';

// the operator status route returns these rows, so no field holds a setting value
export interface PluginStatusRow {
  id: string;
  package: string;
  version: string;
  installedIn: 'hub' | 'operator-root';
  enabled: boolean;
  reason: PluginStatusReason;
  layer?: string;
  missingSettings?: string[];
  settingSources: Record<string, string>;
  ignoredSettings: string[];
  // the hub switch does not reach these parts: the zone controller and the agent read their own flags
  spokeParts: { zoneController: boolean; agent: boolean };
}

export type PluginStatusReasonFields = Pick<PluginStatusRow, 'reason' | 'layer' | 'missingSettings'>;

// the api-client enum repeats this list by hand, since that package cannot import this one
export const PLUGIN_CONFIG_LAYER_KINDS = ['base-preset', 'preset', 'operator-file', 'database', 'overlay'] as const;

export interface PluginConfigLayer {
  kind: (typeof PLUGIN_CONFIG_LAYER_KINDS)[number];
  spec: string;
  version?: string;
}

// one row per enabled plugin; the items are <kind>:<value> strings on the wire, and sources holds layer labels only
export interface PluginGrantRow {
  pluginId: string;
  declared: string[];
  granted: string[];
  missing: string[];
  sources: Record<string, string>;
}

export interface PluginStatusReport {
  sdkVersion: string;
  configLayers: PluginConfigLayer[];
  plugins: PluginStatusRow[];
  grants: PluginGrantRow[];
  management: PluginManagement;
  // revision of the database layer that this process loaded; absent when it loaded none
  databaseRevision?: number;
}

export function configLayers(
  config: LoadedHydraosConfig,
  env: NodeJS.ProcessEnv,
  overlayLabels: readonly string[],
): PluginConfigLayer[] {
  const basePreset = env.HYDRAOS_BASE_PRESET?.trim() ?? '';
  // the file, not the spec: a preset package can have the name "database", and its file is a path
  const kindOf = (layer: LoadedHydraosConfig['layers'][number]): PluginConfigLayer['kind'] => {
    if (layer.file === DATABASE_LAYER_SPEC) return 'database';
    if (layer.spec === config.file) return 'operator-file';
    return layer.spec === basePreset ? 'base-preset' : 'preset';
  };
  return [
    ...config.layers.map((layer): PluginConfigLayer => ({
      kind: kindOf(layer),
      spec: layer.spec,
      ...(layer.version === undefined ? {} : { version: layer.version }),
    })),
    ...overlayLabels.map((label): PluginConfigLayer => ({ kind: 'overlay', spec: label })),
  ];
}

export function byPluginId(a: PluginStatusRow, b: PluginStatusRow): number {
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}
