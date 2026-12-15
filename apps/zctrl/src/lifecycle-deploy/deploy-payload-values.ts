import { isRecord } from '@repo/utils';

export function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'Array';
  return typeof value;
}

export function hasValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

export function iterableLength(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (typeof value === 'string') return value.length;
  if (isRecord(value)) return Object.keys(value).length;
  throw new TypeError(`expected string | array | object for length check, got ${typeName(value)}`);
}

export function toArray(value: unknown): unknown[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return [...value];
  if (typeof value === 'string') {
    if (value === '') return [];
    return Array.from(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    if (!value) return [];
    throw new TypeError(`'${typeof value}' object is not iterable`);
  }
  if (isRecord(value)) {
    return Object.keys(value);
  }
  throw new TypeError(`'${typeof value}' object is not iterable`);
}

// Explicit null must survive (only a missing key defaults to []) so downstream crashes fire instead of a silent empty dispatch.
export function rawDiskLayoutsField(lifecycleData: Record<string, unknown>): unknown {
  if (!('disk_layouts' in lifecycleData)) return [];
  return lifecycleData['disk_layouts'];
}
