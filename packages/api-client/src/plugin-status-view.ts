import {
  grantRowsWithItems,
  isBindingBound,
  layerText,
  pluginSettingSources,
  pluginWhy,
  unboundCandidates,
} from './plugin-status-text';
import type { PluginStatus, PluginStatusRow } from './schemas/plugins';

export type AttentionLevel = 'error' | 'warning' | 'note';

interface AttentionFact {
  pluginId?: string;
  contract?: string;
  code?: string;
  message: string;
  /** Replaces the level of the rule for this one item. */
  level?: AttentionLevel;
}

interface AttentionRule {
  level: AttentionLevel;
  items(status: PluginStatus): AttentionFact[];
}

// a plugin row with a reason from a newer hub matches no rule, so it gives no item
const ATTENTION_RULES = {
  'load-failed': {
    level: 'error',
    items: (status) =>
      status.plugins
        .filter((row) => row.reason === 'load-failed')
        .map((row) => ({ pluginId: row.id, message: `The manifest of ${row.id} failed to load.` })),
  },
  'missing-grant': {
    level: 'error',
    items: (status) =>
      grantRowsWithItems(status.grants)
        .filter((row) => row.missing.length > 0)
        .map((row) => ({
          pluginId: row.pluginId,
          message: `${row.pluginId} declares ${row.missing.join(', ')}, which no layer grants.`,
        })),
  },
  'not-configured': {
    level: 'warning',
    items: (status) =>
      status.plugins
        .filter((row) => row.reason === 'not-configured')
        .map((row) => ({ pluginId: row.id, message: `${row.id} is off: ${pluginWhy(row, status.configLayers)}.` })),
  },
  'ignored-settings': {
    level: 'warning',
    items: (status) =>
      status.plugins
        .filter((row) => row.ignoredSettings.length > 0)
        .map((row) => ({
          pluginId: row.id,
          message: `${row.id} does not read these settings: ${row.ignoredSettings.join(', ')}.`,
        })),
  },
  'unbound-provider': {
    level: 'note',
    items: (status) =>
      unboundCandidates(status.bindings).map(({ candidate, contract, holder }) => ({
        pluginId: candidate,
        contract,
        message: `${candidate} provides ${contract}, which ${holder} holds. Its other contributions stay active.`,
      })),
  },
  notice: {
    level: 'warning',
    items: (status) =>
      status.notices.map((notice) => ({
        code: notice.code,
        message: notice.message,
        level: notice.level === 'warn' ? 'warning' : 'note',
      })),
  },
} satisfies Record<string, AttentionRule>;

export type AttentionKind = keyof typeof ATTENTION_RULES;

export interface AttentionItem {
  kind: AttentionKind;
  level: AttentionLevel;
  pluginId?: string;
  contract?: string;
  code?: string;
  message: string;
}

const LEVEL_ORDER: Record<AttentionLevel, number> = { error: 0, warning: 1, note: 2 };

function isAttentionKind(kind: string): kind is AttentionKind {
  return kind in ATTENTION_RULES;
}

/** What an operator must look at, worst level first and then by plugin id. */
export function attentionItems(status: PluginStatus): AttentionItem[] {
  const items = Object.keys(ATTENTION_RULES)
    .filter(isAttentionKind)
    .flatMap((kind) => {
      const rule: AttentionRule = ATTENTION_RULES[kind];
      return rule.items(status).map((fact): AttentionItem => ({ ...fact, kind, level: fact.level ?? rule.level }));
    });
  return items.sort(
    (a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] || (a.pluginId ?? '').localeCompare(b.pluginId ?? ''),
  );
}

export interface StatusSummary {
  installed: number;
  enabled: number;
  attention: Record<AttentionLevel, number>;
  contracts: { bound: number; total: number };
  sdkVersion: string;
}

export function statusSummary(status: PluginStatus): StatusSummary {
  const attention: Record<AttentionLevel, number> = { error: 0, warning: 0, note: 0 };
  for (const item of attentionItems(status)) attention[item.level] += 1;
  return {
    installed: status.plugins.length,
    enabled: status.plugins.filter((row) => row.enabled).length,
    attention,
    contracts: { bound: status.bindings.filter(isBindingBound).length, total: status.bindings.length },
    sdkVersion: status.sdkVersion,
  };
}

export interface PluginDetail {
  row: PluginStatusRow;
  why: string;
  settings: { key: string; source: string }[];
  contracts: {
    defines: string[];
    provides: string[];
    holds: string[];
    candidateOnly: { contract: string; holder: string }[];
  };
  grants: { granted: { item: string; source: string }[]; missing: string[] };
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/** Every fact of one plugin, or undefined when the hub has no plugin with the id. */
export function pluginDetail(status: PluginStatus, pluginId: string): PluginDetail | undefined {
  const row = status.plugins.find((plugin) => plugin.id === pluginId);
  if (row === undefined) return undefined;
  const layers = status.configLayers;
  const { bindings } = status;
  const grant = grantRowsWithItems(status.grants).find((entry) => entry.pluginId === pluginId);

  return {
    row,
    why: pluginWhy(row, layers),
    settings: pluginSettingSources(row, layers),
    contracts: {
      defines: unique(bindings.filter((entry) => entry.definedBy === pluginId).map((entry) => entry.contract)),
      provides: unique(bindings.filter((entry) => entry.candidates.includes(pluginId)).map((entry) => entry.contract)),
      holds: unique(bindings.filter((entry) => entry.provider === pluginId).map((entry) => entry.contract)),
      candidateOnly: unboundCandidates(bindings)
        .filter((entry) => entry.candidate === pluginId)
        .map(({ contract, holder }) => ({ contract, holder })),
    },
    grants: {
      granted: (grant?.granted ?? []).map((item) => ({
        item,
        source: layerText(grant?.sources[item] ?? '', layers),
      })),
      missing: grant?.missing ?? [],
    },
  };
}
