import { isRecord } from './type-guards';

export const IPAM_CHANGELOG_TABLES = [
  'Vrf',
  'Prefix',
  'IpAddress',
  'Vlan',
  'IpRange',
  'Asn',
  'VlanGroup',
  'IpamPrefixVlanRole',
  'Gateway',
  'PrefixVrrpBinding',
  'TagAssignment',
  'Tag',
] as const;
export type IpamChangelogTable = (typeof IPAM_CHANGELOG_TABLES)[number];

export const isIpamChangelogTable = (value: string): value is IpamChangelogTable =>
  IPAM_CHANGELOG_TABLES.some((table) => table === value);

/** Written only by a forced port delete, for the ports and cables it removes. */
export const DCIM_CHANGELOG_TABLES = [
  'Cable',
  'Interface',
  'ConsolePort',
  'ConsoleServerPort',
  'PowerPort',
  'PowerOutlet',
  'FrontPort',
  'RearPort',
] as const;
export type DcimChangelogTable = (typeof DCIM_CHANGELOG_TABLES)[number];
export type ChangelogTable = IpamChangelogTable | DcimChangelogTable;

export const CHANGELOG_ACTIONS = ['create', 'update', 'delete'] as const;
export type ChangelogAction = (typeof CHANGELOG_ACTIONS)[number];

export type ChangelogJson = string | number | boolean | null | ChangelogJson[] | { [key: string]: ChangelogJson };
export type ChangelogSnapshot = { [key: string]: ChangelogJson };
export type ChangelogChanges = Record<string, { before: ChangelogJson; after: ChangelogJson }>;

// Bumped on every write, so it would show as a change on every row.
const IGNORED_FIELDS = new Set(['updatedAt']);

function toChangelogJson(value: unknown): ChangelogJson {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toChangelogJson);
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, toChangelogJson(entry)]));
  }
  return String(value);
}

/** `relations` names the included relation keys to leave out; Prisma `_count` keys are always dropped. */
export function changelogSnapshot(row: object, relations: readonly string[] = []): ChangelogSnapshot {
  const snapshot: ChangelogSnapshot = {};
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith('_') || relations.includes(key)) continue;
    snapshot[key] = toChangelogJson(value);
  }
  return snapshot;
}

export function diffChangelogSnapshots(
  before: ChangelogSnapshot | null,
  after: ChangelogSnapshot | null,
): ChangelogChanges {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const changes: ChangelogChanges = {};
  for (const key of keys) {
    if (IGNORED_FIELDS.has(key)) continue;
    const previous = before?.[key] ?? null;
    const next = after?.[key] ?? null;
    if (JSON.stringify(previous) !== JSON.stringify(next)) {
      changes[key] = { before: previous, after: next };
    }
  }
  return changes;
}

const isEmptySnapshot = (snapshot: unknown) => !isRecord(snapshot) || Object.keys(snapshot).length === 0;

/** IPAM deletes are mostly archives, so a newly set `deletedAt` reads as a delete. */
export function changelogAction(before: unknown, after: unknown): ChangelogAction {
  if (isEmptySnapshot(before)) return 'create';
  if (isEmptySnapshot(after)) return 'delete';
  if (isRecord(before) && isRecord(after) && before.deletedAt == null && after.deletedAt != null) return 'delete';
  return 'update';
}

export function parseChangelogChanges(diff: unknown): ChangelogChanges {
  if (!isRecord(diff)) return {};
  const changes: ChangelogChanges = {};
  for (const [key, entry] of Object.entries(diff)) {
    if (IGNORED_FIELDS.has(key) || !isRecord(entry)) continue;
    changes[key] = { before: toChangelogJson(entry.before), after: toChangelogJson(entry.after) };
  }
  return changes;
}

export interface ChangelogRowInput {
  id: string;
  tableName: string;
  pk: string;
  before: unknown;
  after: unknown;
  diff: unknown;
  actorId: string | null;
  createdAt: Date;
}

const snapshotOrNull = (value: unknown) => (isRecord(value) && Object.keys(value).length > 0 ? value : null);

/** A changelog row as the read APIs return it; rows of non-IPAM tables yield nothing. */
export function presentChangelogRows<TRow extends ChangelogRowInput>(
  rows: TRow[],
  actors: ReadonlyMap<string, { id: string; name: string }>,
) {
  return rows.flatMap(({ tableName, before, after, diff, actorId, ...row }) => {
    if (!isIpamChangelogTable(tableName)) return [];
    return {
      ...row,
      tableName,
      action: changelogAction(before, after),
      actor: (actorId && actors.get(actorId)) || null,
      changes: parseChangelogChanges(diff),
      before: snapshotOrNull(before),
      after: snapshotOrNull(after),
    };
  });
}

/** Display name for a changelog actor: the user's name, else their email. */
export const changelogActorName = (user: { name: string | null; email: string }) => user.name || user.email;
