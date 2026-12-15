export function coercePort(value: unknown, fallback = 623): number {
  if (value === undefined) return fallback;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      return Math.trunc(Number(trimmed));
    }
    throw new TypeError(`invalid literal for int() with base 10: '${value}'`);
  }
  throw new TypeError(
    `int() argument must be a string, a bytes-like object or a real number, not '${value === null ? 'NoneType' : typeof value}'`,
  );
}

export function coerceTimeout(value: unknown, fallback = 300): number {
  if (value === undefined) return fallback;
  if (value === null) return Number.POSITIVE_INFINITY;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

export function coerceTimeoutStrict(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  throw new TypeError(`probeForTokens: timeout must be a finite number or numeric string; received ${typeof value}`);
}

export function coerceStringList(value: unknown, fallback: string[]): string[] {
  if (value === null || value === undefined) return fallback;
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string') {
    return Array.from(value);
  }
  throw new TypeError(`'${value === null ? 'NoneType' : typeof value}' object is not iterable`);
}

export function coerceOptionalString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  return null;
}
