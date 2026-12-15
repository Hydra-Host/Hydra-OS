import {
  bindingBound,
  bindingWhy,
  grantSources,
  pluginSettingSources,
  pluginWhy,
  unboundCandidates,
  type PluginConfigLayer,
  type PluginContractBinding,
  type PluginGrantRow,
  type PluginStatusRow,
} from '@repo/api-client';
import type { TableColumn } from '../../tui/components/table-renderer.js';

function settingsFrom(row: PluginStatusRow, layers: readonly PluginConfigLayer[]): string {
  return pluginSettingSources(row, layers)
    .map(({ key, source }) => `${key}: ${source}`)
    .join(', ');
}

export function pluginColumns(layers: readonly PluginConfigLayer[]): TableColumn<PluginStatusRow>[] {
  return [
    { header: 'PLUGIN', accessor: (row) => row.id, noShrink: true },
    { header: 'VERSION', accessor: (row) => row.version },
    { header: 'ON', accessor: (row) => (row.enabled ? 'yes' : 'no') },
    { header: 'WHY', accessor: (row) => pluginWhy(row, layers) },
    { header: 'SETTINGS FROM', accessor: (row) => settingsFrom(row, layers) },
  ];
}

export function contractColumns(layers: readonly PluginConfigLayer[]): TableColumn<PluginContractBinding>[] {
  return [
    { header: 'CONTRACT', accessor: (row) => row.contract },
    { header: 'KIND', accessor: (row) => row.cardinality },
    { header: 'BOUND', accessor: bindingBound },
    { header: 'WHY', accessor: (row) => bindingWhy(row, layers) },
  ];
}

export function grantColumns(layers: readonly PluginConfigLayer[]): TableColumn<PluginGrantRow>[] {
  return [
    { header: 'PLUGIN', accessor: (row) => row.pluginId, noShrink: true },
    { header: 'GRANTED', accessor: (row) => row.granted.join(', ') },
    { header: 'FROM', accessor: (row) => grantSources(row, layers).join(', '), noShrink: true },
  ];
}

export function notBoundLines(bindings: readonly PluginContractBinding[]): string[] {
  const unbound = unboundCandidates(bindings);
  const candidateWidth = Math.max(0, ...unbound.map((line) => line.candidate.length));
  const contractWidth = Math.max(0, ...unbound.map((line) => line.contract.length));
  return unbound.map(
    (line) =>
      `${line.candidate.padEnd(candidateWidth)}   ${line.contract.padEnd(contractWidth)}   ${line.holder} holds the binding`,
  );
}
