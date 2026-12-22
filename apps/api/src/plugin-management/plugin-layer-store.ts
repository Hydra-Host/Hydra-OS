import type { LayerChange, PluginLayerDocument } from '@hydrahost/plugins-config';
import type { PluginLayerEdit } from '@repo/api-client';

export const PLUGIN_LAYER_STORE = Symbol('PLUGIN_LAYER_STORE');

export interface StoredRevision {
  number: number;
  document: PluginLayerDocument;
  changes: LayerChange[];
  authorId: string | null;
  authorEmail: string | null;
  appliedAt: Date;
}

export interface StoredPending {
  version: number;
  baseRevision: number | null;
  edits: { edit: PluginLayerEdit; authorEmail: string | null }[];
}

export interface BootRecord {
  id: string;
  hostname: string;
  pid: number;
  revision: number | null;
  recovery: string | null;
  startedAt: Date;
  lastSeenAt: Date;
}

// a write names the version that it read: 0 only when no row exists, and a cleared row keeps its own version.
// No version is used twice, so a stale write is refused after an apply or a discard.
export interface PluginLayerStore {
  latestRevision(): Promise<StoredRevision | null>;
  revision(number: number): Promise<StoredRevision | null>;
  listRevisions(limit: number): Promise<StoredRevision[]>;
  pending(): Promise<StoredPending | null>;
  // the version of the row, cleared or not: the one that the next write names. 0 when no row exists.
  pendingVersion(): Promise<number>;
  savePending(next: Omit<StoredPending, 'version'>, expectedVersion: number): Promise<StoredPending>;
  clearPending(expectedVersion: number): Promise<void>;
  // stores the revision and removes the pending set as one step
  applyPending(input: Omit<StoredRevision, 'number' | 'appliedAt'>, expectedVersion: number): Promise<StoredRevision>;
  // the store sets lastSeenAt and measures each window with its own clock, so the clock of a hub cannot hide a record
  upsertBootRecord(record: Omit<BootRecord, 'lastSeenAt'>): Promise<void>;
  liveBootRecords(windowMs: number): Promise<BootRecord[]>;
  bootRecordsOfHost(hostname: string): Promise<BootRecord[]>;
  deleteBootRecords(ids: readonly string[]): Promise<void>;
  pruneBootRecords(windowMs: number): Promise<void>;
}

export class PendingVersionConflict extends Error {
  constructor() {
    super('The pending changes were changed by another session');
  }
}
