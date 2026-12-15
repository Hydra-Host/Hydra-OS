import { describe, expect, it } from 'vitest';
import { getValueHints } from '../value-hints.js';

const DOCUMENTED_DEVICE_SORT_FIELDS = [
  'name',
  'nickname',
  'status',
  'gpuCount',
  'memory',
  'isListed',
  'hourlyPrice',
  'ipv4',
  'createdAt',
];

describe.each(['dcim servers', 'dcim decommissioned-servers'])('%s --sort hints', (commandPath) => {
  it('offers asc and desc for exactly the documented sortable fields', () => {
    const expected = DOCUMENTED_DEVICE_SORT_FIELDS.flatMap((f) => [`${f}:asc`, `${f}:desc`]);
    expect([...(getValueHints(commandPath, '--sort') ?? [])].sort()).toEqual(expected.sort());
  });

  it('does not offer gpuModel, which the API cannot sort by', () => {
    const hints = getValueHints(commandPath, '--sort') ?? [];
    expect(hints).not.toContain('gpuModel:asc');
    expect(hints).not.toContain('gpuModel:desc');
  });
});
