// The snapshot preflight: what the snapshot step does for each switch value, and when the boot stops.
import { type DbLayerSwitch, PLUGIN_MANAGEMENT_VALUES } from '@hydrahost/plugins-config';
import { describe, expect, it, vi } from 'vitest';

import { assertLayerSnapshot, checkLayerSnapshot, snapshotAction } from '../plugin-layer-preflight';

const APPLIED: DbLayerSwitch = { mode: 'applied' };
const OFF: DbLayerSwitch = { mode: 'off' };
const PINNED: DbLayerSwitch = { mode: 'pinned', revision: 3 };
const STEP = 'Run "node dist/scripts/write-plugin-layer-snapshot.js" before the hub';
const RECOVERY = 'set HYDRAOS_PLUGIN_DB_LAYER=off to boot without the database layer';

describe('snapshotAction', () => {
  it('removes the snapshot when management is off, whatever the switch says', () => {
    expect(snapshotAction('off', { mode: 'applied' })).toBe('remove');
    expect(snapshotAction('off', { mode: 'pinned', revision: 3 })).toBe('remove');
  });

  it.each(PLUGIN_MANAGEMENT_VALUES)('removes the snapshot when the switch is off and management is %s', (value) => {
    expect(snapshotAction(value, { mode: 'off' })).toBe('remove');
  });

  it('writes the latest revision when management is on and the switch is not set', () => {
    expect(snapshotAction('config', { mode: 'applied' })).toBe('write-latest');
    expect(snapshotAction('full', { mode: 'applied' })).toBe('write-latest');
  });

  it('writes the pinned revision', () => {
    expect(snapshotAction('full', { mode: 'pinned', revision: 3 })).toEqual({ pinned: 3 });
  });
});

describe('assertLayerSnapshot', () => {
  it('passes when management is off', () => {
    expect(() =>
      assertLayerSnapshot({ management: 'off', switchValue: APPLIED, latest: 5, snapshotRevision: undefined }),
    ).not.toThrow();
  });

  it('passes when the switch is off', () => {
    expect(() =>
      assertLayerSnapshot({ management: 'full', switchValue: OFF, latest: 5, snapshotRevision: undefined }),
    ).not.toThrow();
  });

  it('passes with no revision and no snapshot', () => {
    expect(() =>
      assertLayerSnapshot({ management: 'full', switchValue: APPLIED, latest: null, snapshotRevision: undefined }),
    ).not.toThrow();
  });

  it('throws and names the step when a revision exists and no snapshot exists', () => {
    expect(() =>
      assertLayerSnapshot({ management: 'config', switchValue: APPLIED, latest: 5, snapshotRevision: undefined }),
    ).toThrow(
      'The hub has plugin config revision 5, but the snapshot step did not run (HYDRAOS_PLUGIN_LAYER_SNAPSHOT). Run "node dist/scripts/write-plugin-layer-snapshot.js" before the hub, or set HYDRAOS_PLUGIN_DB_LAYER=off to boot without the database layer.',
    );
  });

  it('passes with no revision and a marker', () => {
    expect(() =>
      assertLayerSnapshot({
        management: 'full',
        switchValue: APPLIED,
        latest: null,
        snapshotRevision: undefined,
        snapshotRead: true,
      }),
    ).not.toThrow();
  });

  it('throws when a revision exists and the snapshot is a marker', () => {
    const check = () =>
      assertLayerSnapshot({
        management: 'full',
        switchValue: APPLIED,
        latest: 5,
        snapshotRevision: undefined,
        snapshotRead: true,
      });

    expect(check).toThrow('The hub has plugin config revision 5, but the snapshot holds no revision');
    expect(check).toThrow(STEP);
  });

  it('throws when a revision is pinned and the snapshot is a marker', () => {
    expect(() =>
      assertLayerSnapshot({
        management: 'full',
        switchValue: PINNED,
        latest: null,
        snapshotRevision: undefined,
        snapshotRead: true,
      }),
    ).toThrow('HYDRAOS_PLUGIN_DB_LAYER pins plugin config revision 3, but the snapshot holds no revision');
  });

  it('throws when the snapshot holds an older revision', () => {
    const check = () =>
      assertLayerSnapshot({ management: 'full', switchValue: APPLIED, latest: 5, snapshotRevision: 4 });

    expect(check).toThrow('The hub has plugin config revision 5, but the snapshot holds revision 4');
    expect(check).toThrow(STEP);
    expect(check).toThrow(RECOVERY);
  });

  it('throws when the snapshot holds a revision and the hub has none', () => {
    expect(() =>
      assertLayerSnapshot({ management: 'full', switchValue: APPLIED, latest: null, snapshotRevision: 2 }),
    ).toThrow('The hub has no plugin config revision, but the snapshot holds revision 2');
  });

  it('passes when the snapshot holds the latest revision', () => {
    expect(() =>
      assertLayerSnapshot({ management: 'full', switchValue: APPLIED, latest: 5, snapshotRevision: 5 }),
    ).not.toThrow();
  });

  it('passes when the snapshot holds the pinned revision', () => {
    expect(() =>
      assertLayerSnapshot({ management: 'full', switchValue: PINNED, latest: 5, snapshotRevision: 3 }),
    ).not.toThrow();
  });

  it.each([
    [5, 'the snapshot holds revision 5'],
    [undefined, 'no snapshot exists'],
  ])('throws and names the recovery switch when the snapshot is %s and revision 3 is pinned', (held, text) => {
    const check = () =>
      assertLayerSnapshot({ management: 'full', switchValue: PINNED, latest: 5, snapshotRevision: held });

    expect(check).toThrow(`HYDRAOS_PLUGIN_DB_LAYER pins plugin config revision 3, but ${text}`);
    expect(check).toThrow(RECOVERY);
  });
});

describe('checkLayerSnapshot', () => {
  const readLatest = (latest: number | null) => vi.fn(async () => latest);

  it('reads no revision when management or the switch is off', async () => {
    const read = readLatest(5);

    await checkLayerSnapshot({ management: 'off', switchValue: APPLIED, snapshotRevision: undefined }, 'pg://db', read);
    await checkLayerSnapshot({ management: 'full', switchValue: OFF, snapshotRevision: undefined }, 'pg://db', read);

    expect(read).not.toHaveBeenCalled();
  });

  it('skips the check when no database is configured', async () => {
    const read = readLatest(5);

    await checkLayerSnapshot({ management: 'full', switchValue: APPLIED, snapshotRevision: undefined }, ' ', read);
    await checkLayerSnapshot({ management: 'full', switchValue: APPLIED, snapshotRevision: 1 }, undefined, read);

    expect(read).not.toHaveBeenCalled();
  });

  it('compares the snapshot with the latest revision of the database', async () => {
    const facts = { management: 'full', switchValue: APPLIED } as const;

    await expect(checkLayerSnapshot({ ...facts, snapshotRevision: 5 }, 'pg://db', readLatest(5))).resolves.toBe(
      undefined,
    );
    await expect(
      checkLayerSnapshot({ ...facts, snapshotRevision: undefined }, 'pg://db', readLatest(null)),
    ).resolves.toBe(undefined);
    await expect(checkLayerSnapshot({ ...facts, snapshotRevision: undefined }, 'pg://db', readLatest(5))).rejects.toThrow(
      'the snapshot step did not run',
    );
  });

  it('checks a pinned revision with no database read', async () => {
    const read = readLatest(9);
    const facts = { management: 'full', switchValue: PINNED } as const;

    await expect(checkLayerSnapshot({ ...facts, snapshotRevision: 3 }, undefined, read)).resolves.toBe(undefined);
    await expect(checkLayerSnapshot({ ...facts, snapshotRevision: 9 }, undefined, read)).rejects.toThrow(
      'HYDRAOS_PLUGIN_DB_LAYER pins plugin config revision 3',
    );
    expect(read).not.toHaveBeenCalled();
  });
});
