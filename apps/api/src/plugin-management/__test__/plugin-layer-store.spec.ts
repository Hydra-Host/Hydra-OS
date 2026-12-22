// The version rules of the pending change set, on the in-memory store that the service specs use.
import { EMPTY_LAYER_DOCUMENT } from '@hydrahost/plugins-config';
import type { PluginLayerEdit } from '@repo/api-client';
import { beforeEach, describe, expect, it } from 'vitest';

import { PendingVersionConflict } from '../plugin-layer-store';
import { InMemoryPluginLayerStore } from './in-memory-plugin-layer-store';

const EDIT: PluginLayerEdit = { kind: 'enabled', package: '@hydrahost/plugin-hello-world', value: true };
const PENDING = { baseRevision: null, edits: [{ edit: EDIT, authorEmail: 'owner@example.com' }] };
const REVISION = { document: EMPTY_LAYER_DOCUMENT, changes: [], authorId: 'user-1', authorEmail: null };

describe('InMemoryPluginLayerStore', () => {
  let store: InMemoryPluginLayerStore;

  beforeEach(() => {
    store = new InMemoryPluginLayerStore();
  });

  it('counts the version up from 1 and refuses a write with another version', async () => {
    expect(await store.savePending(PENDING, 0)).toMatchObject({ version: 1 });
    expect(await store.savePending(PENDING, 1)).toMatchObject({ version: 2 });

    await expect(store.savePending(PENDING, 0)).rejects.toBeInstanceOf(PendingVersionConflict);
    await expect(store.savePending(PENDING, 1)).rejects.toBeInstanceOf(PendingVersionConflict);
    expect((await store.pending())?.version).toBe(2);
  });

  it('clears with the stored version only, and with 0 only when no set exists', async () => {
    await expect(store.clearPending(0)).resolves.toBeUndefined();
    await store.savePending(PENDING, 0);

    await expect(store.clearPending(0)).rejects.toBeInstanceOf(PendingVersionConflict);
    await expect(store.clearPending(1)).resolves.toBeUndefined();
    expect(await store.pending()).toBeNull();
  });

  it('applies only a pending set that exists with the given version', async () => {
    await expect(store.applyPending(REVISION, 0)).rejects.toBeInstanceOf(PendingVersionConflict);
    await store.savePending(PENDING, 0);
    await expect(store.applyPending(REVISION, 2)).rejects.toBeInstanceOf(PendingVersionConflict);

    const applied = await store.applyPending(REVISION, 1);

    expect(applied.number).toBe(1);
    expect(await store.pending()).toBeNull();
    expect(await store.latestRevision()).toBe(applied);
  });

  it('never gives a version again after a discard, so a stale write stays refused', async () => {
    await store.savePending(PENDING, 0);
    await store.clearPending(1);

    await expect(store.savePending(PENDING, 1)).rejects.toBeInstanceOf(PendingVersionConflict);
    await expect(store.clearPending(1)).rejects.toBeInstanceOf(PendingVersionConflict);
    await expect(store.applyPending(REVISION, 1)).rejects.toBeInstanceOf(PendingVersionConflict);
    expect(await store.pending()).toBeNull();

    const next = await store.savePending(PENDING, await store.pendingVersion());

    expect(next.version).toBeGreaterThan(1);
    await expect(store.savePending(PENDING, 1)).rejects.toBeInstanceOf(PendingVersionConflict);
    await expect(store.clearPending(1)).rejects.toBeInstanceOf(PendingVersionConflict);
    await expect(store.applyPending(REVISION, 1)).rejects.toBeInstanceOf(PendingVersionConflict);
    expect((await store.pending())?.version).toBe(next.version);
  });

  it('never gives a version again after an apply, so a stale write stays refused', async () => {
    await store.savePending(PENDING, 0);
    await store.applyPending(REVISION, 1);

    await expect(store.savePending(PENDING, 1)).rejects.toBeInstanceOf(PendingVersionConflict);

    const next = await store.savePending(PENDING, await store.pendingVersion());

    expect(next.version).toBeGreaterThan(1);
    await expect(store.savePending(PENDING, 1)).rejects.toBeInstanceOf(PendingVersionConflict);
    await expect(store.clearPending(1)).rejects.toBeInstanceOf(PendingVersionConflict);
    await expect(store.applyPending(REVISION, 1)).rejects.toBeInstanceOf(PendingVersionConflict);
    expect(await store.latestRevision()).toMatchObject({ number: expect.any(Number) });
    expect((await store.listRevisions(50)).length).toBe(1);
  });

  it('reads a set with no edits as no pending set', async () => {
    const saved = await store.savePending({ baseRevision: null, edits: [] }, 0);

    expect(await store.pending()).toBeNull();
    await expect(store.applyPending(REVISION, saved.version)).rejects.toBeInstanceOf(PendingVersionConflict);
    expect((await store.savePending(PENDING, saved.version)).version).toBeGreaterThan(saved.version);
  });

  it('matches version 0 only when no row exists, and a cleared row only with its own version', async () => {
    expect(await store.pendingVersion()).toBe(0);
    await store.savePending(PENDING, 0);
    await store.clearPending(1);

    expect(await store.pendingVersion()).toBe(2);
    await expect(store.savePending(PENDING, 0)).rejects.toBeInstanceOf(PendingVersionConflict);
    await expect(store.clearPending(0)).rejects.toBeInstanceOf(PendingVersionConflict);
    await expect(store.clearPending(2)).resolves.toBeUndefined();
    expect(await store.savePending(PENDING, 2)).toMatchObject({ version: 3 });
  });

  it('refuses the write of a stale page after another operator saved and applied a set', async () => {
    await store.savePending(PENDING, 0);
    await store.clearPending(1);
    const stale = await store.pendingVersion();
    const saved = await store.savePending(PENDING, stale);
    await store.applyPending(REVISION, saved.version);

    await expect(store.savePending(PENDING, stale)).rejects.toBeInstanceOf(PendingVersionConflict);
    await expect(store.savePending(PENDING, 0)).rejects.toBeInstanceOf(PendingVersionConflict);
    await expect(store.applyPending(REVISION, stale)).rejects.toBeInstanceOf(PendingVersionConflict);
    expect(await store.pending()).toBeNull();
    expect(await store.pendingVersion()).toBe(saved.version + 1);
  });
});
