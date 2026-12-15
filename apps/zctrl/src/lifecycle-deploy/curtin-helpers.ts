import { StorageConfigError } from './curtin.errors.js';

export const NESTED_RAID_LEVELS: Record<string, { inner: string; outer: string }> = {
  raid50: { inner: 'raid5', outer: 'raid0' },
  raid60: { inner: 'raid6', outer: 'raid0' },
};

export const RAID_MIN_MEMBERS: Record<string, number> = {
  raid0: 2,
  raid1: 2,
  raid5: 3,
  raid6: 4,
  raid10: 4,
};

export function splitIntoInnerGroups(partitionIds: string[]): string[][] {
  const half = Math.ceil(partitionIds.length / 2);
  return [partitionIds.slice(0, half), partitionIds.slice(half)];
}

export function normalizeMdName(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const m = /(?:^|\/)(md\d+)\b/.exec(name.trim());
  return m?.[1] ?? null;
}

export function mountpointLabel(mountpoint: string): string {
  return mountpoint.replace(/^\/+|\/+$/g, '').replace(/\//g, '-') || 'data';
}

export function coerceDiskSize(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '' || !/^[+-]?\d+(_\d+)*$/.test(trimmed)) {
      throw new TypeError(`invalid integer: '${value}'`);
    }
    return parseInt(trimmed.replace(/_/g, ''), 10);
  }
  if (typeof value === 'boolean') return value ? 1 : 0;
  throw new TypeError(`expected a string or number for disk size, got ${value === null ? 'null' : typeof value}`);
}

export function coerceRequestedSize(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  throw new TypeError(
    `expected an integer number of bytes for size, got ${typeof value === 'number' ? value : typeof value}`,
  );
}

export function requireKey(group: Record<string, unknown>, key: string): unknown {
  if (!(key in group)) {
    throw new StorageConfigError(`'${key}'`);
  }
  return group[key];
}
