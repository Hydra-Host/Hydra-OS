import { isRecord } from './type-guards';

const MISS: unique symbol = Symbol('miss');

export function isDigitString(value: string): boolean {
  return /^\d+$/.test(value);
}

function traverse(obj: unknown, path: string, separator: string): unknown {
  let current: unknown = obj;
  for (const key of path.split(separator)) {
    if (isDigitString(key)) {
      const index = parseInt(key, 10);
      if (Array.isArray(current)) {
        if (index < 0 || index >= current.length) return MISS;
        current = current[index];
      } else if (typeof current === 'string') {
        if (index < 0 || index >= current.length) return MISS;
        current = current.charAt(index);
      } else if (isRecord(current)) {
        return MISS;
      } else {
        return MISS;
      }
    } else if (isRecord(current)) {
      if (!(key in current)) return MISS;
      current = current[key];
    } else {
      return MISS;
    }
  }
  return current;
}

export function extractNestedValue(obj: unknown, path: string, separator = '_', defaultValue: unknown = null): unknown {
  if (obj == null || !path) return defaultValue;
  const result = traverse(obj, path, separator);
  return result === MISS ? defaultValue : result;
}
