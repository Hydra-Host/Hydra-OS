import { describe, expect, it } from 'vitest';
import {
  changelogAction,
  changelogSnapshot,
  diffChangelogSnapshots,
  isIpamChangelogTable,
  parseChangelogChanges,
  presentChangelogRows,
} from '../changelog';

describe('changelogSnapshot', () => {
  it('keeps columns as JSON and drops counts and named relations', () => {
    const snapshot = changelogSnapshot(
      {
        id: 'g-1',
        asn: BigInt(65001),
        createdAt: new Date('2026-01-01T00:00:00Z'),
        bondParameters: { mode: '802.3ad' },
        zone: { id: 'z-1', name: 'phx' },
        _count: { vlans: 3 },
      },
      ['zone'],
    );

    expect(snapshot).toEqual({
      id: 'g-1',
      asn: 65001,
      createdAt: '2026-01-01T00:00:00.000Z',
      bondParameters: { mode: '802.3ad' },
    });
  });
});

describe('diffChangelogSnapshots', () => {
  it('lists changed fields only and ignores updatedAt', () => {
    expect(
      diffChangelogSnapshots(
        { name: 'a', vid: 10, updatedAt: '1', tags: ['x'] },
        { name: 'b', vid: 10, updatedAt: '2', tags: ['x'], description: 'new' },
      ),
    ).toEqual({ name: { before: 'a', after: 'b' }, description: { before: null, after: 'new' } });
  });

  it('lists every field of a create', () => {
    expect(diffChangelogSnapshots(null, { name: 'a' })).toEqual({ name: { before: null, after: 'a' } });
  });
});

describe('changelogAction', () => {
  it.each([
    [null, { id: 1 }, 'create'],
    [{}, { id: 1 }, 'create'],
    [{ id: 1 }, null, 'delete'],
    [{ id: 1 }, {}, 'delete'],
    [{ id: 1, deletedAt: null }, { id: 1, deletedAt: '2026-01-01' }, 'delete'],
    [{ id: 1, deletedAt: null }, { id: 1, deletedAt: null, name: 'b' }, 'update'],
  ])('reads %j → %j as %s', (before, after, action) => {
    expect(changelogAction(before, after)).toBe(action);
  });
});

describe('parseChangelogChanges', () => {
  it('keeps before/after pairs and skips malformed and ignored entries', () => {
    expect(
      parseChangelogChanges({ name: { before: 'a', after: 'b' }, updatedAt: { before: 1, after: 2 }, junk: 5 }),
    ).toEqual({ name: { before: 'a', after: 'b' } });
    expect(parseChangelogChanges(null)).toEqual({});
  });
});

describe('isIpamChangelogTable', () => {
  it('covers the vrrp binding and tag assignment rows a scenario capture reads', () => {
    expect(isIpamChangelogTable('PrefixVrrpBinding')).toBe(true);
    expect(isIpamChangelogTable('TagAssignment')).toBe(true);
  });

  it('covers the rows written when a tag itself is created, updated or deleted', () => {
    expect(isIpamChangelogTable('Tag')).toBe(true);
  });
});

describe('presentChangelogRows', () => {
  const base = {
    id: 'c-1',
    tableName: 'Prefix',
    pk: 'p-1',
    before: { name: 'a' },
    after: { name: 'b' },
    diff: { name: { before: 'a', after: 'b' } },
    actorId: 'u-1',
    createdAt: new Date('2026-01-01T00:00:00Z'),
  };

  it('nests the actor, derives the action and drops rows of other tables', () => {
    const actors = new Map([['u-1', { id: 'u-1', name: 'Ops' }]]);

    expect(presentChangelogRows([base, { ...base, id: 'c-2', tableName: 'Device' }], actors)).toEqual([
      {
        id: 'c-1',
        tableName: 'Prefix',
        pk: 'p-1',
        action: 'update',
        actor: { id: 'u-1', name: 'Ops' },
        changes: { name: { before: 'a', after: 'b' } },
        before: { name: 'a' },
        after: { name: 'b' },
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ]);
  });

  it('reads an empty snapshot as null and an unknown actor as null', () => {
    const [entry] = presentChangelogRows([{ ...base, before: {}, actorId: 'gone' }], new Map());

    expect(entry).toMatchObject({ action: 'create', actor: null, before: null });
  });
});
