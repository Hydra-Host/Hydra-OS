import { describe, expect, it } from 'vitest';
import { buildPrefixTree, prefixTreeNodes } from '../prefix-tree';

const row = (id: string, prefix: string, parentId: string | null, usedCount = 0) => ({
  id,
  parentId,
  prefix,
  status: 'ACTIVE',
  role: null,
  vrfId: 'vrf-1',
  vrfName: 'blue',
  zoneId: null,
  zoneName: null,
  usedCount,
});

const ROWS = [
  row('a', '10.0.0.0/16', null),
  row('b', '10.0.0.0/24', 'a', 127),
  row('c', '10.0.0.0/26', 'b', 1),
  row('d', '10.0.1.0/24', 'a'),
  row('e', '192.168.0.0/24', null),
];

describe('buildPrefixTree', () => {
  it('nests three levels under their closest container', () => {
    const tree = buildPrefixTree(ROWS, 3);

    expect(tree.map((node) => node.id)).toEqual(['a', 'e']);
    expect(tree[0]?.children?.map((node) => [node.id, node.depth, node.childCount])).toEqual([
      ['b', 2, 1],
      ['d', 2, 0],
    ]);
    expect(tree[0]?.children?.[0]?.children?.map((node) => node.id)).toEqual(['c']);
  });

  it('stops at the depth limit and keeps the child count', () => {
    const [root] = buildPrefixTree(ROWS, 1);

    expect(root).toMatchObject({ id: 'a', childCount: 2 });
    expect(root?.children).toBeUndefined();
  });

  it('leaves the parent id out of every node', () => {
    const [root] = buildPrefixTree(ROWS, 3);

    expect(root).toBeDefined();
    expect(root).not.toHaveProperty('parentId');
    expect(root?.children?.[0]).toBeDefined();
    expect(root?.children?.[0]).not.toHaveProperty('parentId');
  });

  it('roots a row whose container is out of scope', () => {
    expect(buildPrefixTree(ROWS.slice(1, 3), 3).map((node) => node.id)).toEqual(['b']);
  });
});

describe('prefixTreeNodes', () => {
  it('nests summaries and utilization', () => {
    const [root] = prefixTreeNodes(ROWS, 2);

    expect(root?.vrf).toEqual({ id: 'vrf-1', name: 'blue' });
    expect(root?.zone).toBeNull();
    expect(root?.children?.[0]?.utilization).toEqual({ used: 127, size: '254', percent: 50 });
  });
});
