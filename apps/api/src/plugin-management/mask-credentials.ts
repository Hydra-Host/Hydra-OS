import { withoutUrlCredentials } from '@hydrahost/plugins-config';
import type { PluginLayerChange, PluginLayerDocument, PluginLayerEdit } from '@repo/api-client';

export function maskDocument(document: PluginLayerDocument): PluginLayerDocument {
  return {
    ...document,
    plugins: document.plugins.map((entry) => ({
      ...entry,
      settings: Object.fromEntries(
        Object.entries(entry.settings).map(([key, value]) => [key, withoutUrlCredentials(value).value]),
      ),
    })),
  };
}

export function maskEdit(edit: PluginLayerEdit): PluginLayerEdit {
  switch (edit.kind) {
    case 'setting':
      return { ...edit, value: withoutUrlCredentials(edit.value).value };
    case 'replace':
      return { ...edit, document: maskDocument(edit.document) };
    default:
      return edit;
  }
}

export function maskChange(change: PluginLayerChange): PluginLayerChange {
  if (change.area !== 'setting') return change;
  return {
    ...change,
    ...(change.before === undefined ? {} : { before: withoutUrlCredentials(change.before).value }),
    ...(change.after === undefined ? {} : { after: withoutUrlCredentials(change.after).value }),
  };
}
