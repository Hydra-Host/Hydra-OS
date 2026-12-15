import type { PluginConfigLayer, PluginContractBinding, PluginGrantRow, PluginStatusRow } from './schemas/plugins';

// an operator file label is a path, so a client names its kind instead
export function layerText(label: string, layers: readonly PluginConfigLayer[]): string {
  return layers.some((layer) => layer.kind === 'operator-file' && layer.spec === label) ? 'operator file' : label;
}

export function layerLabel(layer: PluginConfigLayer): string {
  return layer.version === undefined ? layer.spec : `${layer.spec}@${layer.version}`;
}

export function layerChain(layers: readonly PluginConfigLayer[]): string {
  if (layers.length === 0) return '(none)';
  return layers.map(layerLabel).join(' → ');
}

// a client may not validate responses, so a code from a newer hub reaches the default branch
export function pluginWhy(row: PluginStatusRow, layers: readonly PluginConfigLayer[]): string {
  const layer = layerText(row.layer ?? '', layers);
  const missing = row.missingSettings ?? [];
  switch (row.reason) {
    case 'default-on':
      return 'on by default';
    case 'configured':
      return 'on: settings are complete';
    case 'layer-on':
      return `on in ${layer}`;
    case 'default-off':
      return 'off by default';
    case 'layer-off':
      return `off in ${layer}`;
    case 'not-configured':
      return missing.length === 0 ? 'not configured' : `not configured: ${missing.join(', ')}`;
    case 'load-failed':
      return 'off: its manifest failed to load';
    case 'no-hub-backend':
      return 'off: no hub backend';
    default:
      return row.reason;
  }
}

export function pluginSettingSources(
  row: PluginStatusRow,
  layers: readonly PluginConfigLayer[],
): { key: string; source: string }[] {
  return Object.entries(row.settingSources).map(([key, label]) => ({ key, source: layerText(label, layers) }));
}

export function isBindingBound(row: PluginContractBinding): boolean {
  if (row.provider !== null) return true;
  if (row.reason === 'owner-fallback') return row.fallback !== undefined;
  return row.reason === 'every-candidate' && row.candidates.length > 0;
}

export function bindingBound(row: PluginContractBinding): string {
  const keyed = (provider: string): string => (row.key === undefined ? provider : `${row.key} → ${provider}`);
  if (!isBindingBound(row)) return keyed('(none)');
  if (row.provider !== null) return keyed(row.provider);
  return row.fallback !== undefined && row.reason === 'owner-fallback' ? row.fallback : row.candidates.join(', ');
}

export function bindingWhy(row: PluginContractBinding, layers: readonly PluginConfigLayer[]): string {
  switch (row.reason) {
    case 'bind':
    case 'prefer':
      return `${row.reason} (${layerText(row.layer ?? '', layers)})`;
    case 'only-candidate':
      return 'only candidate';
    case 'owner-fallback':
      return 'owner fallback';
    case 'no-candidate':
      return 'no candidate';
    case 'every-candidate':
      return row.candidates.length > 0 ? 'each record picks' : 'no candidate';
    default:
      return row.reason;
  }
}

export function grantSources(row: PluginGrantRow, layers: readonly PluginConfigLayer[]): string[] {
  return [...new Set(row.granted.map((item) => layerText(row.sources[item] ?? '', layers)))];
}

export interface UnboundCandidate {
  candidate: string;
  contract: string;
  holder: string;
}

/** Candidates of a `one` contract that another plugin holds. Their other contributions stay active. */
export function unboundCandidates(bindings: readonly PluginContractBinding[]): UnboundCandidate[] {
  return bindings.flatMap((row) => {
    const holder = row.provider;
    if (row.cardinality !== 'one' || holder === null) return [];
    return row.candidates
      .filter((candidate) => candidate !== holder)
      .map((candidate) => ({ candidate, contract: row.contract, holder }));
  });
}

// a hub before 1.7.0 serves no grants
export function grantRowsWithItems(grants: readonly PluginGrantRow[] | undefined): PluginGrantRow[] {
  return (grants ?? []).filter((row) => row.declared.length > 0 || row.granted.length > 0);
}
