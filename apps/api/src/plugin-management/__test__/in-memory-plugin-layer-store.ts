import {
  type BootRecord,
  PendingVersionConflict,
  type PluginLayerStore,
  type StoredPending,
  type StoredRevision,
} from '../plugin-layer-store';

export class InMemoryPluginLayerStore implements PluginLayerStore {
  private revisions: StoredRevision[] = [];
  private current: StoredPending | null = null;
  private lastVersion = 0;
  private records = new Map<string, BootRecord>();

  async latestRevision(): Promise<StoredRevision | null> {
    return this.revisions.at(-1) ?? null;
  }

  async revision(number: number): Promise<StoredRevision | null> {
    return this.revisions.find((revision) => revision.number === number) ?? null;
  }

  async listRevisions(limit: number): Promise<StoredRevision[]> {
    return [...this.revisions].reverse().slice(0, limit);
  }

  async pending(): Promise<StoredPending | null> {
    return this.current;
  }

  async pendingVersion(): Promise<number> {
    return this.lastVersion;
  }

  async savePending(next: Omit<StoredPending, 'version'>, expectedVersion: number): Promise<StoredPending> {
    this.assertVersion(expectedVersion);
    const saved = { ...next, version: this.nextVersion() };
    // a set with no edits is no pending set
    this.current = next.edits.length === 0 ? null : saved;
    return saved;
  }

  async clearPending(expectedVersion: number): Promise<void> {
    this.assertVersion(expectedVersion);
    if (this.current !== null) this.nextVersion();
    this.current = null;
  }

  async applyPending(
    input: Omit<StoredRevision, 'number' | 'appliedAt'>,
    expectedVersion: number,
  ): Promise<StoredRevision> {
    if (this.current === null) throw new PendingVersionConflict();
    this.assertVersion(expectedVersion);
    this.nextVersion();
    this.current = null;
    const revision = { ...input, number: this.revisions.length + 1, appliedAt: new Date() };
    this.revisions.push(revision);
    return revision;
  }

  async upsertBootRecord(record: Omit<BootRecord, 'lastSeenAt'>): Promise<void> {
    this.records.set(record.id, { ...record, lastSeenAt: new Date() });
  }

  async liveBootRecords(windowMs: number): Promise<BootRecord[]> {
    return [...this.records.values()].filter((record) => record.lastSeenAt.getTime() >= Date.now() - windowMs);
  }

  async bootRecordsOfHost(hostname: string): Promise<BootRecord[]> {
    return [...this.records.values()].filter((record) => record.hostname === hostname);
  }

  async deleteBootRecords(ids: readonly string[]): Promise<void> {
    for (const id of ids) this.records.delete(id);
  }

  async pruneBootRecords(windowMs: number): Promise<void> {
    for (const record of this.records.values()) {
      if (record.lastSeenAt.getTime() < Date.now() - windowMs) this.records.delete(record.id);
    }
  }

  private nextVersion(): number {
    this.lastVersion += 1;
    return this.lastVersion;
  }

  private assertVersion(expectedVersion: number): void {
    if (this.lastVersion !== expectedVersion) throw new PendingVersionConflict();
  }
}
