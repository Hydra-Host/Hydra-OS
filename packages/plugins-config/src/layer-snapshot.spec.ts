// The snapshot file reader and writer, and the HYDRAOS_PLUGIN_DB_LAYER switch.
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { parseDbLayerSwitch, readLayerSnapshot, writeLayerSnapshot } from './layer-snapshot.js';

const LAYER = {
  plugins: [{ package: '@example/plugin-foo', enabled: true, settings: { token: 'snapshot-secret-token' } }],
  bind: {},
  prefer: {},
  grants: {},
};

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function snapshotFile(content?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'hydraos-snapshot-'));
  roots.push(root);
  const file = join(root, 'layer.json');
  if (content !== undefined) writeFileSync(file, content);
  return file;
}

describe('readLayerSnapshot', () => {
  it('returns undefined when the variable is not set', () => {
    expect(readLayerSnapshot({})).toBeUndefined();
    expect(readLayerSnapshot({ HYDRAOS_PLUGIN_LAYER_SNAPSHOT: '  ' })).toBeUndefined();
  });

  it('returns undefined when the file does not exist', () => {
    expect(readLayerSnapshot({ HYDRAOS_PLUGIN_LAYER_SNAPSHOT: snapshotFile() })).toBeUndefined();
  });

  it('reads the revision and the layer', () => {
    const file = snapshotFile(JSON.stringify({ revision: 7, layer: LAYER }));

    expect(readLayerSnapshot({ HYDRAOS_PLUGIN_LAYER_SNAPSHOT: file })).toEqual({ revision: 7, layer: LAYER });
  });

  it('reads a marker that holds no revision', () => {
    const file = snapshotFile(JSON.stringify({ revision: null }));

    expect(readLayerSnapshot({ HYDRAOS_PLUGIN_LAYER_SNAPSHOT: file })).toEqual({ revision: null });
  });

  it('refuses a marker that carries a layer', () => {
    const file = snapshotFile(JSON.stringify({ revision: null, layer: LAYER }));

    expect(() => readLayerSnapshot({ HYDRAOS_PLUGIN_LAYER_SNAPSHOT: file })).toThrow(/Invalid plugin layer snapshot/);
  });

  it('throws with the file name on invalid JSON, and without the text of the file', () => {
    const file = snapshotFile('{"revision": 7, "layer": snapshot-secret-token');
    const read = () => readLayerSnapshot({ HYDRAOS_PLUGIN_LAYER_SNAPSHOT: file });

    expect(read).toThrow(`Invalid plugin layer snapshot ${file}: not valid JSON`);
    expect(read).not.toThrow(/snapshot-secret-token/);
  });

  it('throws with the file name and the field on a document that the layer schema refuses', () => {
    const file = snapshotFile(JSON.stringify({ revision: 7, layer: { ...LAYER, extends: ['@example/preset'] } }));

    expect(() => readLayerSnapshot({ HYDRAOS_PLUGIN_LAYER_SNAPSHOT: file })).toThrow(
      new RegExp(`^Invalid plugin layer snapshot ${file}:\\n  • layer: Unrecognized key\\(s\\) in object: 'extends'$`),
    );
  });
});

describe('writeLayerSnapshot', () => {
  it('writes a marker that readLayerSnapshot reads back', () => {
    const file = snapshotFile();

    writeLayerSnapshot(file, { revision: null });

    expect(readLayerSnapshot({ HYDRAOS_PLUGIN_LAYER_SNAPSHOT: file })).toEqual({ revision: null });
  });

  it('writes a file that readLayerSnapshot reads back, for the owner only', () => {
    const file = snapshotFile('stale');
    chmodSync(file, 0o644);

    writeLayerSnapshot(file, { revision: 3, layer: LAYER });

    expect(readLayerSnapshot({ HYDRAOS_PLUGIN_LAYER_SNAPSHOT: file })).toEqual({ revision: 3, layer: LAYER });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ revision: 3, layer: LAYER });
  });

  it('refuses a snapshot that the schema refuses and leaves the file as it was', () => {
    const file = snapshotFile('stale');

    expect(() => writeLayerSnapshot(file, { revision: 0, layer: LAYER })).toThrow();
    expect(readFileSync(file, 'utf8')).toBe('stale');
  });
});

describe('parseDbLayerSwitch', () => {
  it('parses off, a number and an empty value of HYDRAOS_PLUGIN_DB_LAYER', () => {
    expect(parseDbLayerSwitch({})).toEqual({ mode: 'applied' });
    expect(parseDbLayerSwitch({ HYDRAOS_PLUGIN_DB_LAYER: ' ' })).toEqual({ mode: 'applied' });
    expect(parseDbLayerSwitch({ HYDRAOS_PLUGIN_DB_LAYER: 'off' })).toEqual({ mode: 'off' });
    expect(parseDbLayerSwitch({ HYDRAOS_PLUGIN_DB_LAYER: '12' })).toEqual({ mode: 'pinned', revision: 12 });
  });

  it.each(['on', '0', '-1', '1.5', '1e3', '99999999999999999999'])(
    'throws on %s, which is not off or a positive integer',
    (value) => {
      expect(() => parseDbLayerSwitch({ HYDRAOS_PLUGIN_DB_LAYER: value })).toThrow(
        `HYDRAOS_PLUGIN_DB_LAYER must be off or a revision number, got "${value}"`,
      );
    },
  );
});
