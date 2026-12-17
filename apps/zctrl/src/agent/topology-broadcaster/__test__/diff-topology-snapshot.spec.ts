import { describe, expect, it } from 'vitest';

import { loadCorpus } from '../../../__test__/load-corpus.js';
import { diffTopologySnapshot } from '../topology-broadcaster.service';
import type { LogKind } from '../topology-broadcaster.types';

interface DiffVector {
  name: string;
  input: { prev: string[] | null; curr: string[] };
  expected: { should_broadcast: boolean; added: string[]; removed: string[]; log_kind: LogKind };
}

interface TopologySnapshotDiffCorpus {
  version: string;
  vectors: DiffVector[];
}

const corpus = loadCorpus<TopologySnapshotDiffCorpus>({
  name: 'topology-snapshot-diff-v1',
  sha256: '2f20f1a41a8fb1b764a7a6a49855e75843c1210eaeb8fa48768d669ff2dc1647',
  minVectors: { vectors: 40 },
});

const outputs = corpus.vectors.map((v) => {
  const diff = diffTopologySnapshot(v.input.prev === null ? null : new Set(v.input.prev), new Set(v.input.curr));
  return {
    v,
    diff,
    canonical: {
      should_broadcast: diff.shouldBroadcast,
      added: [...diff.added].sort(),
      removed: [...diff.removed].sort(),
      log_kind: diff.logKind,
    },
  };
});

describe('topology-snapshot-diff-v1 corpus shape', () => {
  it('every vector has prev, curr and the four expected fields with locked types', () => {
    for (const v of corpus.vectors) {
      expect(v.input.prev === null || Array.isArray(v.input.prev)).toBe(true);
      expect(Array.isArray(v.input.curr)).toBe(true);
      expect(Object.keys(v.expected).sort()).toEqual(['added', 'log_kind', 'removed', 'should_broadcast']);
      expect(typeof v.expected.should_broadcast).toBe('boolean');
      expect(Array.isArray(v.expected.added)).toBe(true);
      expect(Array.isArray(v.expected.removed)).toBe(true);
      expect(['initial', 'unchanged', 'change']).toContain(v.expected.log_kind);
    }
  });
});

describe('topology-snapshot-diff-v1 replay against diffTopologySnapshot', () => {
  it.each(outputs.map((o) => [o.v.name, o] as const))('%s', (_name, { v, canonical }) => {
    expect(canonical).toEqual(v.expected);
  });

  it('broadcasts unless the diff is unchanged', () => {
    for (const { diff } of outputs) expect(diff.shouldBroadcast).toBe(diff.logKind !== 'unchanged');
  });

  it('initial diffs only come from a null prev and carry all of curr as added', () => {
    for (const { v, diff } of outputs) {
      expect(diff.logKind === 'initial').toBe(v.input.prev === null);
      if (diff.logKind === 'initial') {
        expect(diff.removed.size).toBe(0);
        expect([...diff.added].sort()).toEqual([...new Set(v.input.curr)].sort());
      }
    }
  });

  it('unchanged diffs carry no added or removed', () => {
    for (const { diff } of outputs.filter((o) => o.diff.logKind === 'unchanged')) {
      expect(diff.added.size).toBe(0);
      expect(diff.removed.size).toBe(0);
    }
  });

  it('a change never lists one host as both added and removed', () => {
    for (const { diff } of outputs.filter((o) => o.diff.logKind === 'change')) {
      for (const host of diff.added) expect(diff.removed.has(host)).toBe(false);
    }
  });
});

describe('diffTopologySnapshot', () => {
  it('returns exactly shouldBroadcast, added, removed, logKind', () => {
    expect(Object.keys(diffTopologySnapshot(null, new Set())).sort()).toEqual([
      'added',
      'logKind',
      'removed',
      'shouldBroadcast',
    ]);
  });

  it('initial diff returns curr as added', () => {
    const diff = diffTopologySnapshot(null, new Set(['a', 'b']));
    expect(diff).toMatchObject({ shouldBroadcast: true, logKind: 'initial' });
    expect([...diff.added].sort()).toEqual(['a', 'b']);
    expect(diff.removed.size).toBe(0);
  });

  it('initial diff of an empty curr still broadcasts because the empty-poll guard lives in pollOnce', () => {
    const diff = diffTopologySnapshot(null, new Set());
    expect(diff).toMatchObject({ shouldBroadcast: true, logKind: 'initial' });
    expect(diff.added.size).toBe(0);
    expect(diff.removed.size).toBe(0);
  });

  it('identical sets are unchanged', () => {
    const diff = diffTopologySnapshot(new Set(['a', 'b']), new Set(['b', 'a']));
    expect(diff).toMatchObject({ shouldBroadcast: false, logKind: 'unchanged' });
    expect(diff.added.size).toBe(0);
    expect(diff.removed.size).toBe(0);
  });

  it('an empty prev is not null: empty to empty is unchanged', () => {
    expect(diffTopologySnapshot(new Set(), new Set())).toMatchObject({ shouldBroadcast: false, logKind: 'unchanged' });
  });

  it('an empty prev is not null: empty to non-empty is a change, not initial', () => {
    const diff = diffTopologySnapshot(new Set(), new Set(['a']));
    expect(diff).toMatchObject({ shouldBroadcast: true, logKind: 'change' });
    expect([...diff.added]).toEqual(['a']);
    expect(diff.removed.size).toBe(0);
  });

  it('change computes added and removed by set difference', () => {
    const diff = diffTopologySnapshot(new Set(['a', 'b', 'c']), new Set(['b', 'c', 'd']));
    expect(diff.logKind).toBe('change');
    expect([...diff.added]).toEqual(['d']);
    expect([...diff.removed]).toEqual(['a']);
  });

  it('added and removed are Sets', () => {
    const diff = diffTopologySnapshot(new Set(['a']), new Set(['b']));
    expect(diff.added).toBeInstanceOf(Set);
    expect(diff.removed).toBeInstanceOf(Set);
  });

  it('compares hostnames case-sensitively', () => {
    const diff = diffTopologySnapshot(new Set(['Zctrl-A']), new Set(['zctrl-a']));
    expect(diff.logKind).toBe('change');
    expect([...diff.added]).toEqual(['zctrl-a']);
    expect([...diff.removed]).toEqual(['Zctrl-A']);
  });
});
