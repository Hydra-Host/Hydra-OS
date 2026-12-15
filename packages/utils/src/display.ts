import { isRecord } from './type-guards';

export function formatCellValue(value: unknown): string {
  switch (true) {
    case value == null:
      return '-';
    case typeof value === 'boolean':
      return value ? 'Yes' : 'No';
    case typeof value === 'string':
      return value;
    case typeof value === 'number':
      return String(value);
    case Array.isArray(value):
      return `[${value.length} items]`;
    case isRecord(value):
      return `{${Object.keys(value).length} fields}`;
    default:
      return String(value);
  }
}

export function formatColumnHeader(key: string): string {
  return key
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Distinct `name`s of option rows, in first-seen order; feeds enum filter pills. */
export function uniqueNames(rows: Array<{ name?: string }> | undefined): string[] {
  const names = new Set<string>();
  for (const row of rows ?? []) {
    if (row.name !== undefined) names.add(row.name);
  }
  return [...names];
}
