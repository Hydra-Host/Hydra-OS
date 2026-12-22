// PrismaPluginLayerStore against a migrated Postgres: the same version rules as the in-memory store.
import { pluginLayerDocumentSchema } from '@hydrahost/plugins-config';
import { createPrismaClient, type PrismaClient as ImportedPrismaClient } from '@repo/database';
import { Test } from '@nestjs/testing';
import type { PluginLayerEdit } from '@repo/api-client';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createFreshDatabase, type FreshDatabase } from '../../__test__/fresh-database';
import { PendingVersionConflict, type StoredRevision } from '../plugin-layer-store';
import { PrismaPluginLayerStore } from '../prisma-plugin-layer-store';

const HELLO = '@hydrahost/plugin-hello-world';
const EDIT: PluginLayerEdit = { kind: 'setting', package: HELLO, key: 'greeting', value: { text: 'Hi' } };
const PENDING = { baseRevision: null, edits: [{ edit: EDIT, authorEmail: 'owner@example.com' }] };
const DOCUMENT = pluginLayerDocumentSchema.parse({
  plugins: [{ package: HELLO, enabled: true, settings: { greeting: { text: 'Hi' } } }],
  bind: { 'hydraos/geocoder/v1': 'google-maps' },
  prefer: {},
  grants: { 'hello-world': ['db:full'] },
});
const REVISION: Omit<StoredRevision, 'number' | 'appliedAt'> = {
  document: DOCUMENT,
  changes: [{ area: 'enabled', subject: HELLO, after: true }],
  authorId: 'user-1',
  authorEmail: 'owner@example.com',
};

describe('PrismaPluginLayerStore (real migrated Postgres)', () => {
  let database: FreshDatabase | undefined;
  let prisma: ImportedPrismaClient;
  let store: PrismaPluginLayerStore;

  beforeAll(async () => {
    database = await createFreshDatabase('hydraos_plugin_layer_store');
    prisma = createPrismaClient({ connectionString: database.url });
    const moduleRef = await Test.createTestingModule({
      providers: [PrismaPluginLayerStore, { provide: PrismaClient, useValue: prisma }],
    }).compile();
    store = moduleRef.get(PrismaPluginLayerStore);
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await database?.drop();
  }, 60_000);

  beforeEach(async () => {
    await prisma.pluginConfigPending.deleteMany();
    await prisma.pluginConfigRevision.deleteMany();
    await prisma.pluginConfigBootRecord.deleteMany();
  });

  it('counts the version up from 1 and refuses a write with another version', async () => {
    expect(await store.pending()).toBeNull();
    expect(await store.savePending(PENDING, 0)).toMatchObject({ version: 1 });
    expect(await store.savePending(PENDING, 1)).toMatchObject({ version: 2 });

    await expect(store.savePending(PENDING, 0)).rejects.toBeInstanceOf(PendingVersionConflict);
    await expect(store.savePending(PENDING, 1)).rejects.toBeInstanceOf(PendingVersionConflict);
    expect(await store.pending()).toEqual({ ...PENDING, version: 2 });
  });

  it('clears with the stored version only, and with 0 only when no set exists', async () => {
    await expect(store.clearPending(0)).resolves.toBeUndefined();
    await store.savePending(PENDING, 0);

    await expect(store.clearPending(0)).rejects.toBeInstanceOf(PendingVersionConflict);
    await expect(store.clearPending(2)).rejects.toBeInstanceOf(PendingVersionConflict);
    await expect(store.clearPending(1)).resolves.toBeUndefined();
    expect(await store.pending()).toBeNull();
  });

  it('applies a pending set one time and keeps it when the version is stale', async () => {
    await expect(store.applyPending(REVISION, 0)).rejects.toBeInstanceOf(PendingVersionConflict);
    await store.savePending(PENDING, 0);
    await expect(store.applyPending(REVISION, 2)).rejects.toBeInstanceOf(PendingVersionConflict);
    expect(await store.latestRevision()).toBeNull();
    expect((await store.pending())?.version).toBe(1);

    const applied = await store.applyPending(REVISION, 1);

    expect(applied).toMatchObject({ ...REVISION, number: expect.any(Number), appliedAt: expect.any(Date) });
    expect(await store.pending()).toBeNull();
    await expect(store.applyPending(REVISION, 1)).rejects.toBeInstanceOf(PendingVersionConflict);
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

  it('lets one of two concurrent first writes win', async () => {
    const results = await Promise.allSettled([store.savePending(PENDING, 0), store.savePending(PENDING, 0)]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const lost = results.filter((result) => result.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(lost[0].reason).toBeInstanceOf(PendingVersionConflict);
    expect((await store.pending())?.version).toBe(1);
  });

  it('lets one of two concurrent writers on the same version win', async () => {
    await store.savePending(PENDING, 0);

    const results = await Promise.allSettled([store.savePending(PENDING, 1), store.savePending(PENDING, 1)]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const lost = results.filter((result) => result.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(lost[0].reason).toBeInstanceOf(PendingVersionConflict);
    expect((await store.pending())?.version).toBe(2);
  });

  it('lets one of two concurrent applies of the same version win and stores one revision', async () => {
    await store.savePending(PENDING, 0);

    const results = await Promise.allSettled([store.applyPending(REVISION, 1), store.applyPending(REVISION, 1)]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const lost = results.filter((result) => result.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(lost[0].reason).toBeInstanceOf(PendingVersionConflict);
    expect(await store.listRevisions(50)).toHaveLength(1);
    expect(await store.pending()).toBeNull();
  });

  it('reads the revisions newest first and one by number', async () => {
    await store.savePending(PENDING, 0);
    const first = await store.applyPending(REVISION, 1);
    const next = await store.savePending(PENDING, await store.pendingVersion());
    const second = await store.applyPending({ ...REVISION, authorEmail: null }, next.version);

    expect(second.number).toBeGreaterThan(first.number);
    expect(await store.latestRevision()).toEqual(second);
    expect(await store.revision(first.number)).toEqual(first);
    expect(await store.revision(second.number + 1)).toBeNull();
    expect((await store.listRevisions(50)).map((revision) => revision.number)).toEqual([second.number, first.number]);
    expect(await store.listRevisions(1)).toEqual([second]);
  });

  it('refuses a stored document that is not a layer document', async () => {
    await prisma.pluginConfigRevision.create({ data: { document: { extends: ['x'] }, changes: [] } });

    await expect(store.latestRevision()).rejects.toThrow();
  });

  it('keeps one boot record per process and stamps it with the database clock', async () => {
    const startedAt = new Date('2026-12-10T08:00:00Z');
    const record = { id: 'hub-a:1:x', hostname: 'hub-a', pid: 1, revision: null, recovery: 'off', startedAt };
    await store.upsertBootRecord(record);
    await store.upsertBootRecord({ ...record, revision: 3 });
    await store.upsertBootRecord({ ...record, id: 'hub-b:2:y', hostname: 'hub-b' });
    const [{ now }] = await prisma.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;

    const live = await store.liveBootRecords(60_000);

    expect(live).toMatchObject([
      { ...record, revision: 3 },
      { ...record, id: 'hub-b:2:y', hostname: 'hub-b' },
    ]);
    expect(Math.abs(live[0].lastSeenAt.getTime() - now.getTime())).toBeLessThan(60_000);
    expect(await store.bootRecordsOfHost('hub-a')).toMatchObject([{ id: 'hub-a:1:x' }]);
  });

  it('lists only the records inside the window, and prunes and deletes the others', async () => {
    const startedAt = new Date('2026-12-10T08:00:00Z');
    const record = { hostname: 'hub-a', pid: 1, revision: 1, recovery: null, startedAt };
    for (const id of ['live', 'stale', 'stopped']) await store.upsertBootRecord({ ...record, id });
    await prisma.$executeRaw`UPDATE plugin_config_boot_records SET last_seen_at = now() - interval '4 minutes' WHERE id = 'stale'`;

    expect((await store.liveBootRecords(180_000)).map(({ id }) => id).sort()).toEqual(['live', 'stopped']);
    expect(await prisma.pluginConfigBootRecord.count()).toBe(3);

    await store.pruneBootRecords(180_000);
    await store.deleteBootRecords(['stopped', 'missing']);

    expect((await prisma.pluginConfigBootRecord.findMany()).map(({ id }) => id)).toEqual(['live']);
  });
});
