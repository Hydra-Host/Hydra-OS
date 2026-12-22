import { type PluginLayerDocument, pluginLayerDocumentSchema } from '@hydrahost/plugins-config';
import type { PluginLayerEdit } from '@repo/api-client';

interface DraftEntry {
  package: string;
  enabled?: boolean;
  settings: Record<string, unknown>;
}

interface Draft {
  plugins: Map<string, DraftEntry>;
  bind: Map<string, string | Record<string, string>>;
  prefer: Map<string, string[]>;
  grants: Map<string, string[]>;
}

function draftOf(document: PluginLayerDocument): Draft {
  return {
    plugins: new Map(
      document.plugins.map((entry): [string, DraftEntry] => [
        entry.package,
        {
          package: entry.package,
          ...(entry.enabled === undefined ? {} : { enabled: entry.enabled }),
          settings: { ...entry.settings },
        },
      ]),
    ),
    bind: new Map(Object.entries(document.bind)),
    prefer: new Map(Object.entries(document.prefer).map(([contract, ids]) => [contract, [...ids]])),
    grants: new Map(Object.entries(document.grants).map(([id, items]) => [id, [...items]])),
  };
}

// throws a ZodError when the result is not a layer document, for example for an id of a bad form
export function applyLayerEdits(document: PluginLayerDocument, edits: readonly PluginLayerEdit[]): PluginLayerDocument {
  let draft = draftOf(document);
  const entryOf = (name: string): DraftEntry => {
    const existing = draft.plugins.get(name);
    if (existing !== undefined) return existing;
    const created: DraftEntry = { package: name, settings: {} };
    draft.plugins.set(name, created);
    return created;
  };
  for (const edit of edits) {
    switch (edit.kind) {
      case 'replace':
        draft = draftOf(pluginLayerDocumentSchema.parse(edit.document));
        break;
      case 'enabled': {
        const entry = entryOf(edit.package);
        if (edit.value === null) delete entry.enabled;
        else entry.enabled = edit.value;
        break;
      }
      case 'setting': {
        const entry = entryOf(edit.package);
        if (edit.remove === true) delete entry.settings[edit.key];
        else if (edit.value === undefined) throw new Error('A setting edit needs a value or remove: true');
        else entry.settings[edit.key] = edit.value;
        break;
      }
      case 'bind': {
        if (edit.key === undefined) {
          if (edit.plugin === null) draft.bind.delete(edit.contract);
          else draft.bind.set(edit.contract, edit.plugin);
          break;
        }
        const current = draft.bind.get(edit.contract);
        // a keyed edit would drop or replace the plain binding, which it does not name
        if (typeof current === 'string') throw new Error('A keyed bind edit needs a keyed binding');
        const keyed = { ...current };
        if (edit.plugin === null) delete keyed[edit.key];
        else keyed[edit.key] = edit.plugin;
        if (Object.keys(keyed).length === 0) draft.bind.delete(edit.contract);
        else draft.bind.set(edit.contract, keyed);
        break;
      }
      case 'prefer':
        if (edit.plugins === null) draft.prefer.delete(edit.contract);
        else draft.prefer.set(edit.contract, [...edit.plugins]);
        break;
      case 'grant': {
        const held = (draft.grants.get(edit.pluginId) ?? []).filter((item) => item !== edit.item);
        const next = edit.granted ? [...held, edit.item] : held;
        if (next.length === 0) draft.grants.delete(edit.pluginId);
        else draft.grants.set(edit.pluginId, next);
        break;
      }
      default: {
        // a new edit kind fails the build here
        const unknown: never = edit;
        throw new Error(`Unknown plugin layer edit: ${JSON.stringify(unknown)}`);
      }
    }
  }
  return pluginLayerDocumentSchema.parse({
    plugins: [...draft.plugins.values()].filter(
      (entry) => entry.enabled !== undefined || Object.keys(entry.settings).length > 0,
    ),
    bind: Object.fromEntries(draft.bind),
    prefer: Object.fromEntries(draft.prefer),
    grants: Object.fromEntries(draft.grants),
  });
}
