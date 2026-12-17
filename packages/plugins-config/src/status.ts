import type { LoadedHydraosConfig } from './hydraos-config.js';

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
}

export type PluginStatusReasonFields = Pick<PluginStatusRow, 'reason' | 'layer' | 'missingSettings'>;

export interface PluginConfigLayer {
  kind: 'base-preset' | 'preset' | 'operator-file' | 'overlay';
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
}

export function configLayers(
  config: LoadedHydraosConfig,
  env: NodeJS.ProcessEnv,
  overlayLabels: readonly string[],
): PluginConfigLayer[] {
  const basePreset = env.HYDRAOS_BASE_PRESET?.trim() ?? '';
  return [
    ...config.layers.map((layer): PluginConfigLayer => ({
      kind: layer.spec === config.file ? 'operator-file' : layer.spec === basePreset ? 'base-preset' : 'preset',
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
