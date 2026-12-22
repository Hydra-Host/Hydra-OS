import { pluginLayerDocumentSchema } from '@hydrahost/plugins-config';
import { Injectable } from '@nestjs/common';
import { PluginLayerChangeSchema, PluginLayerEditSchema } from '@repo/api-client';
import { PrismaClient } from 'src/prisma/prisma.client';
import { z } from 'zod';

import {
  type BootRecord,
  PendingVersionConflict,
  type PluginLayerStore,
  type StoredPending,
  type StoredRevision,
} from './plugin-layer-store';

const PENDING_ID = 1;

// the row stays after an apply or a discard, with no edits, so that its version never starts again
const CLEARED = { id: PENDING_ID, edits: { equals: [] } };
const HELD = { id: PENDING_ID, NOT: { edits: { equals: [] } } };
const CLEAR = { edits: [], baseRevision: null, version: { increment: 1 } };

const changesSchema = z.array(PluginLayerChangeSchema);
const nowSchema = z.tuple([z.object({ now: z.date() })]);
const editsSchema = z.array(z.object({ edit: PluginLayerEditSchema, authorEmail: z.string().nullable() }));

interface RevisionRow {
  number: number;
  document: unknown;
  changes: unknown;
  authorId: string | null;
  authorEmail: string | null;
  appliedAt: Date;
}

function revisionOf(row: RevisionRow): StoredRevision {
  return {
    number: row.number,
    document: pluginLayerDocumentSchema.parse(row.document),
    changes: changesSchema.parse(row.changes),
    authorId: row.authorId,
    authorEmail: row.authorEmail,
    appliedAt: row.appliedAt,
  };
}

// the round trip gives Prisma a plain JSON value, and drops undefined, which a Json column refuses
function jsonOf(value: unknown) {
  return JSON.parse(JSON.stringify(value));
}

@Injectable()
export class PrismaPluginLayerStore implements PluginLayerStore {
  constructor(private readonly prisma: PrismaClient) {}

  async latestRevision(): Promise<StoredRevision | null> {
    const row = await this.prisma.pluginConfigRevision.findFirst({ orderBy: { number: 'desc' } });
    return row === null ? null : revisionOf(row);
  }

  async revision(number: number): Promise<StoredRevision | null> {
    const row = await this.prisma.pluginConfigRevision.findUnique({ where: { number } });
    return row === null ? null : revisionOf(row);
  }

  async listRevisions(limit: number): Promise<StoredRevision[]> {
    const rows = await this.prisma.pluginConfigRevision.findMany({ orderBy: { number: 'desc' }, take: limit });
    return rows.map(revisionOf);
  }

  async pending(): Promise<StoredPending | null> {
    const row = await this.prisma.pluginConfigPending.findUnique({ where: { id: PENDING_ID } });
    if (row === null) return null;
    const edits = editsSchema.parse(row.edits).map(({ edit, authorEmail }) => ({ edit, authorEmail }));
    return edits.length === 0 ? null : { version: row.version, baseRevision: row.baseRevision, edits };
  }

  async pendingVersion(): Promise<number> {
    const row = await this.prisma.pluginConfigPending.findUnique({
      where: { id: PENDING_ID },
      select: { version: true },
    });
    return row?.version ?? 0;
  }

  async savePending(next: Omit<StoredPending, 'version'>, expectedVersion: number): Promise<StoredPending> {
    const data = { baseRevision: next.baseRevision, edits: jsonOf(next.edits) };
    if (expectedVersion > 0) {
      const updated = await this.prisma.pluginConfigPending.updateManyAndReturn({
        where: { id: PENDING_ID, version: expectedVersion },
        data: { ...data, version: { increment: 1 } },
        select: { version: true },
      });
      if (updated.length === 0) throw new PendingVersionConflict();
      return { ...next, version: updated[0].version };
    }
    const created = await this.prisma.pluginConfigPending.createMany({
      data: [{ id: PENDING_ID, ...data, version: 1 }],
      skipDuplicates: true,
    });
    if (created.count === 0) throw new PendingVersionConflict();
    return { ...next, version: 1 };
  }

  async clearPending(expectedVersion: number): Promise<void> {
    if (expectedVersion === 0) {
      if ((await this.pendingVersion()) !== 0) throw new PendingVersionConflict();
      return;
    }
    const cleared = await this.prisma.pluginConfigPending.updateMany({
      where: { ...HELD, version: expectedVersion },
      data: CLEAR,
    });
    if (cleared.count > 0) return;
    // a cleared row at the version that the caller read has nothing to drop
    const unchanged = await this.prisma.pluginConfigPending.count({ where: { ...CLEARED, version: expectedVersion } });
    if (unchanged === 0) throw new PendingVersionConflict();
  }

  async applyPending(
    input: Omit<StoredRevision, 'number' | 'appliedAt'>,
    expectedVersion: number,
  ): Promise<StoredRevision> {
    return this.prisma.$transaction(async (tx) => {
      const cleared = await tx.pluginConfigPending.updateMany({
        where: { ...HELD, version: expectedVersion },
        data: CLEAR,
      });
      if (cleared.count === 0) throw new PendingVersionConflict();
      const row = await tx.pluginConfigRevision.create({
        data: {
          document: jsonOf(input.document),
          changes: jsonOf(input.changes),
          authorId: input.authorId,
          authorEmail: input.authorEmail,
        },
      });
      return revisionOf(row);
    });
  }

  async upsertBootRecord(record: Omit<BootRecord, 'lastSeenAt'>): Promise<void> {
    const { id, hostname, pid, revision, recovery, startedAt } = record;
    const lastSeenAt = await this.databaseNow();
    await this.prisma.pluginConfigBootRecord.upsert({
      where: { id },
      create: { id, hostname, pid, revision, recovery, startedAt, lastSeenAt },
      update: { revision, recovery, lastSeenAt },
    });
  }

  async liveBootRecords(windowMs: number): Promise<BootRecord[]> {
    return this.prisma.pluginConfigBootRecord.findMany({
      where: { lastSeenAt: { gte: await this.windowStart(windowMs) } },
      orderBy: [{ hostname: 'asc' }, { startedAt: 'asc' }],
    });
  }

  async bootRecordsOfHost(hostname: string): Promise<BootRecord[]> {
    return this.prisma.pluginConfigBootRecord.findMany({ where: { hostname } });
  }

  async deleteBootRecords(ids: readonly string[]): Promise<void> {
    await this.prisma.pluginConfigBootRecord.deleteMany({ where: { id: { in: [...ids] } } });
  }

  async pruneBootRecords(windowMs: number): Promise<void> {
    await this.prisma.pluginConfigBootRecord.deleteMany({
      where: { lastSeenAt: { lt: await this.windowStart(windowMs) } },
    });
  }

  private async windowStart(windowMs: number): Promise<Date> {
    return new Date((await this.databaseNow()).getTime() - windowMs);
  }

  private async databaseNow(): Promise<Date> {
    const [row] = nowSchema.parse(await this.prisma.$queryRaw`SELECT now() AS now`);
    return row.now;
  }
}
