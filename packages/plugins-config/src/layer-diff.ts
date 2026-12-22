import type { PluginLayerDocument } from './layer-document.js';

// also the order of the changes in a diff
export const LAYER_CHANGE_AREAS = ['package', 'enabled', 'setting', 'bind', 'prefer', 'grant'] as const;

// an absent before or after means that the layer holds no value on that side
export interface LayerChange {
  area: (typeof LAYER_CHANGE_AREAS)[number];
  // package name, contract id or plugin id
  subject: string;
  // top-level setting key, key of a one-per-key contract, or grant item
  key?: string;
  before?: unknown;
  after?: unknown;
}

type Values = Map<string, Omit<LayerChange, 'before' | 'after'> & { value: unknown }>;

export function diffLayerDocuments(from: PluginLayerDocument, to: PluginLayerDocument): LayerChange[] {
  const before = valuesOf(from);
  const after = valuesOf(to);
  const changes: LayerChange[] = [];
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(id);
    const next = after.get(id);
    const change = next ?? old;
    if (change === undefined || canonical(old?.value) === canonical(next?.value)) continue;
    const { area, subject, key } = change;
    changes.push({
      area,
      subject,
      ...(key === undefined ? {} : { key }),
      ...(old === undefined ? {} : { before: old.value }),
      ...(next === undefined ? {} : { after: next.value }),
    });
  }
  return changes
    .filter((change) => change.area !== 'package' || !hasValueChange(changes, change.subject))
    .sort(byAreaSubjectKey);
}

// an entry that comes or goes with its values is the value changes alone: one operator action, one change
function hasValueChange(changes: LayerChange[], packageName: string): boolean {
  return changes.some(({ area, subject }) => subject === packageName && (area === 'enabled' || area === 'setting'));
}

function valuesOf(document: PluginLayerDocument): Values {
  const values: Values = new Map();
  const put = (area: LayerChange['area'], subject: string, key: string | undefined, value: unknown): void => {
    values.set(JSON.stringify([area, subject, key ?? null]), { area, subject, key, value });
  };
  for (const entry of document.plugins) {
    put('package', entry.package, undefined, true);
    if (entry.enabled !== undefined) put('enabled', entry.package, undefined, entry.enabled);
    for (const [key, value] of Object.entries(entry.settings)) put('setting', entry.package, key, value);
  }
  for (const [contract, bound] of Object.entries(document.bind)) {
    if (typeof bound === 'string') put('bind', contract, undefined, bound);
    else for (const [key, plugin] of Object.entries(bound)) put('bind', contract, key, plugin);
  }
  for (const [contract, plugins] of Object.entries(document.prefer)) put('prefer', contract, undefined, plugins);
  for (const [pluginId, items] of Object.entries(document.grants)) {
    for (const item of items) put('grant', pluginId, item, true);
  }
  return values;
}

// key order is not a change of a setting value. canonicalJson of @repo/utils is out of reach here, as isRecord is
function canonical(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, nested: unknown) =>
    typeof nested === 'object' && nested !== null && !Array.isArray(nested)
      ? Object.fromEntries(Object.entries(nested).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : nested,
  );
}

function byAreaSubjectKey(a: LayerChange, b: LayerChange): number {
  const area = LAYER_CHANGE_AREAS.indexOf(a.area) - LAYER_CHANGE_AREAS.indexOf(b.area);
  if (area !== 0) return area;
  if (a.subject !== b.subject) return a.subject < b.subject ? -1 : 1;
  const [left, right] = [a.key ?? '', b.key ?? ''];
  if (left === right) return 0;
  return left < right ? -1 : 1;
}
