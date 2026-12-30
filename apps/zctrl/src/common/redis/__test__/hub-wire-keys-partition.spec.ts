// Proves the key builders split along the hub-wire-keys-v1 corpus: hub-wire-keys.ts exports exactly the corpus
// builders and normalizers, and redis-keys.ts exports none of them.
import { describe, expect, it } from 'vitest';

import { loadCorpus } from '../../../__test__/load-corpus.js';
import * as hubWireKeys from '../hub-wire-keys';
import * as redisKeys from '../redis-keys';

interface HubWireKeysCorpus {
  version: string;
  builders: { name: string }[];
  normalizers: { name: string }[];
}

const corpus = loadCorpus<HubWireKeysCorpus>({
  name: 'hub-wire-keys-v1',
  sha256: 'f67db74681bd8ff76377c0903f69fddcf3b5a11dd60715cf2d26e19f85370613',
  minVectors: { builders: 35, normalizers: 4, outside_keys: 8 },
});

const corpusNames = new Set([...corpus.builders, ...corpus.normalizers].map((vector) => vector.name));

describe('redis key builder partition', () => {
  it('exports exactly the corpus builders and normalizers from hub-wire-keys', () => {
    expect(new Set(Object.keys(hubWireKeys))).toEqual(corpusNames);
  });

  it('exports no corpus name from redis-keys', () => {
    expect(Object.keys(redisKeys).filter((name) => corpusNames.has(name))).toEqual([]);
  });

  it('keeps NIL_DEVICE_ID and the saga locks in redis-keys', () => {
    expect(Object.keys(redisKeys)).toEqual(
      expect.arrayContaining(['NIL_DEVICE_ID', 'deviceSagaLock', 'scanSagaLock', 'pluginSagaLock']),
    );
  });
});
