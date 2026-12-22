import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

import { errorMessage, formatZodIssues } from './hydraos-config.js';
import { type PluginLayerSnapshotFile, pluginLayerSnapshotFileSchema } from './layer-document.js';

export type DbLayerSwitch = { mode: 'applied' } | { mode: 'off' } | { mode: 'pinned'; revision: number };

// an absent file is not an error here: the hub preflight has the database and decides whether it is one
export function readLayerSnapshot(env: NodeJS.ProcessEnv): PluginLayerSnapshotFile | undefined {
  const file = env.HYDRAOS_PLUGIN_LAYER_SNAPSHOT?.trim() ?? '';
  if (file === '' || !existsSync(file)) return undefined;
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`Failed to read plugin layer snapshot ${file}: ${errorMessage(error)}`);
  }
  const parsed = pluginLayerSnapshotFileSchema.safeParse(parseJson(file, text));
  if (!parsed.success) throw new Error(`Invalid plugin layer snapshot ${file}:\n${formatZodIssues(parsed.error)}`);
  return parsed.data;
}

// the parser's own text can quote a setting value, so the error drops it
function parseJson(file: string, text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    throw new Error(`Invalid plugin layer snapshot ${file}: not valid JSON`);
  }
}

// rename makes the write atomic and gives a file that already exists the owner-only mode
export function writeLayerSnapshot(file: string, snapshot: PluginLayerSnapshotFile): void {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(pluginLayerSnapshotFileSchema.parse(snapshot)), { mode: 0o600 });
  renameSync(temp, file);
}

export function parseDbLayerSwitch(env: NodeJS.ProcessEnv): DbLayerSwitch {
  const raw = env.HYDRAOS_PLUGIN_DB_LAYER?.trim() ?? '';
  if (raw === '') return { mode: 'applied' };
  if (raw === 'off') return { mode: 'off' };
  const revision = /^[1-9][0-9]*$/.test(raw) ? parseInt(raw, 10) : Number.NaN;
  if (!Number.isSafeInteger(revision)) {
    throw new Error(`HYDRAOS_PLUGIN_DB_LAYER must be off or a revision number, got "${raw}"`);
  }
  return { mode: 'pinned', revision };
}

export function databaseLayerHint(revision?: number): string {
  const layer = revision === undefined ? 'The database layer' : `Revision ${revision} of the database layer`;
  return `${layer} causes this error. Set HYDRAOS_PLUGIN_DB_LAYER=off to start without it.`;
}

// the error keeps its class, so a caller that tests for ContractBindingError still matches
export function annotateDatabaseLayerError(error: unknown, revision?: number): unknown {
  if (error instanceof Error) error.message = `${error.message}\n${databaseLayerHint(revision)}`;
  return error;
}
