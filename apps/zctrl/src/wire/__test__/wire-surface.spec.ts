// Proves the seam exports only the modules P2-T1 moves: the corpus key builders and normalizers, the atom envelope,
// the DHCP and DNS atom value schemas and the lease record schema; NIL_DEVICE_ID and private builders stay out.
import { describe, expect, it } from 'vitest';

import { loadCorpus } from '../../__test__/load-corpus.js';
import * as redisKeys from '../../common/redis/redis-keys';
import * as wire from '../index';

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

const SCHEMAS = [
  'atomEnvelopeFailedSchema',
  'atomEnvelopeOkSchema',
  'atomEnvelopeSchema',
  'DhcpAtomValueSchema',
  'DhcpZoneOpsAtomValueSchema',
  'DnsConfigAtomValueSchema',
  'DnsPrefixOverrideAtomValueSchema',
  'leaseRecordSchema',
];

describe('wire seam surface', () => {
  it('exports exactly the corpus key builders, the normalizers and the moving schemas', () => {
    const keyNames = [...corpus.builders, ...corpus.normalizers].map((vector) => vector.name);
    expect(new Set(Object.keys(wire))).toEqual(new Set([...keyNames, ...SCHEMAS]));
  });

  it('exports nothing from redis-keys', () => {
    expect(Object.keys(wire)).not.toContain('NIL_DEVICE_ID');
    expect(Object.keys(redisKeys).filter((name) => Object.keys(wire).includes(name))).toEqual([]);
  });
});
