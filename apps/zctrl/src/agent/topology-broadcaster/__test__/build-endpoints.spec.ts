import { describe, expect, it } from 'vitest';

import { loadCorpus } from '../../../__test__/load-corpus.js';
import { buildEndpoints } from '../topology-broadcaster.service';

type IterableKind = 'list' | 'tuple' | 'generator' | 'frozenset_sorted';

interface EndpointsVector {
  name: string;
  input: { hostnames: string[]; port: number; iterable_kind: IterableKind };
  expected: { endpoints: Array<{ address: string; bridge_id: string }> };
}

interface TopologyEndpointsCorpus {
  version: string;
  vectors: EndpointsVector[];
}

const corpus = loadCorpus<TopologyEndpointsCorpus>({
  name: 'topology-endpoints-build-v1',
  sha256: '0d06baa0f1a1186635bc0adebf457afea833813d71ff2a93153f660f4d22f087',
  minVectors: { vectors: 57 },
});

function* generate(hostnames: readonly string[]): Generator<string> {
  yield* hostnames;
}

function materialize(hostnames: readonly string[], kind: IterableKind): Iterable<string> {
  switch (kind) {
    case 'list':
      return [...hostnames];
    case 'tuple':
      return Object.freeze([...hostnames]);
    case 'generator':
      return generate(hostnames);
    case 'frozenset_sorted':
      return [...new Set(hostnames)].sort();
    default:
      throw new Error(`unknown iterable kind: ${JSON.stringify(kind)}`);
  }
}

const outputs = corpus.vectors.map((v) => ({
  v,
  endpoints: buildEndpoints(materialize(v.input.hostnames, v.input.iterable_kind), v.input.port),
}));

describe('topology-endpoints-build-v1 replay against buildEndpoints', () => {
  it.each(outputs.map((o) => [o.v.name, o] as const))('%s', (_name, { v, endpoints }) => {
    expect(endpoints.map((e) => ({ address: e.address, bridge_id: e.bridgeId }))).toEqual(v.expected.endpoints);
  });

  it('emits exactly one endpoint per input hostname with no dedupe or filter', () => {
    for (const { v, endpoints } of outputs) expect(endpoints).toHaveLength(v.input.hostnames.length);
  });

  it('bridgeId is the input hostname verbatim', () => {
    for (const { v, endpoints } of outputs) {
      expect(endpoints.map((e) => e.bridgeId)).toEqual(v.input.hostnames);
    }
  });

  it('address is host:port', () => {
    for (const { v, endpoints } of outputs) {
      for (const e of endpoints) expect(e.address).toBe(`${e.bridgeId}:${v.input.port}`);
    }
  });
});

describe('buildEndpoints', () => {
  it('returns an array', () => {
    expect(Array.isArray(buildEndpoints(generate(['zctrl-a']), 443))).toBe(true);
  });

  it('returns empty for an empty array, frozen array or exhausted generator', () => {
    const exhausted = generate(['zctrl-a']);
    expect([...exhausted]).toEqual(['zctrl-a']);
    expect(buildEndpoints([], 443)).toEqual([]);
    expect(buildEndpoints(Object.freeze([]), 443)).toEqual([]);
    expect(buildEndpoints(exhausted, 443)).toEqual([]);
  });

  it('accepts a single-use generator', () => {
    expect(buildEndpoints(generate(['zctrl-a', 'zctrl-b']), 443)).toEqual([
      { address: 'zctrl-a:443', bridgeId: 'zctrl-a' },
      { address: 'zctrl-b:443', bridgeId: 'zctrl-b' },
    ]);
  });

  it('keeps input order', () => {
    expect(buildEndpoints(['c', 'a', 'b'], 1).map((e) => e.bridgeId)).toEqual(['c', 'a', 'b']);
  });

  it('does not dedupe repeated hostnames', () => {
    expect(buildEndpoints(['zctrl-a', 'zctrl-a'], 443)).toEqual([
      { address: 'zctrl-a:443', bridgeId: 'zctrl-a' },
      { address: 'zctrl-a:443', bridgeId: 'zctrl-a' },
    ]);
  });
});
