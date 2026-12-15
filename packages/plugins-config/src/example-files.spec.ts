// proves the two example operator files at the repo root load through the loader and hold the same config
import { createRequire } from 'node:module';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { RECOMMENDED_PRESET } from './edition-env.js';
import { HYDRAOS_CONFIG_STEMS, loadHydraosLayer } from './hydraos-config.js';

const requireFn = createRequire(import.meta.url);
const EXAMPLES = ['hydraos.config.example.ts', 'hydraos.config.example.json'].map((name) =>
  fileURLToPath(new URL(`../../../${name}`, import.meta.url)),
);

function layerOf(file: string): unknown {
  const text = JSON.stringify(loadHydraosLayer(file, requireFn));
  const layer: unknown = JSON.parse(text.replaceAll(file, 'FILE'));
  return layer;
}

describe('the example operator files', () => {
  it.each(EXAMPLES)('%s loads and extends the recommended preset', (file) => {
    const { chain } = loadHydraosLayer(file, requireFn);
    expect(chain.map((layer) => layer.spec)).toEqual([file, RECOMMENDED_PRESET]);
  });

  it('hold the same config in both forms', () => {
    const [ts, json] = EXAMPLES.map(layerOf);
    expect(ts).toEqual(json);
  });

  it.each(EXAMPLES.map((file) => basename(file)))('%s is not a name that the loader reads', (name) => {
    expect(HYDRAOS_CONFIG_STEMS).not.toContain(name);
  });
});
