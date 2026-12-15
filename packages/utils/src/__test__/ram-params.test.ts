// ram params are written verbatim to the installed grub cmdline, so anything outside the allowlist must be rejected.
import { describe, expect, it } from 'vitest';
import { isRamParams } from '..';

describe('isRamParams', () => {
  it.each([{}, { mem: '1248G' }, { mem: '512M' }, { mem: '2T' }])('accepts %j', (value) => {
    expect(isRamParams(value)).toBe(true);
  });

  it.each([
    ['unknown key', { memmap: '1G$0x1000' }],
    ['allowed key beside unknown key', { mem: '1248G', iommu: 'off' }],
    ['missing unit', { mem: '1248' }],
    ['zero', { mem: '0G' }],
    ['lowercase unit', { mem: '1248g' }],
    ['cmdline injection', { mem: '1248G init=/bin/sh' }],
    ['quote breakout', { mem: '1248G"' }],
    ['non-string value', { mem: 1248 }],
    ['array', ['mem=1248G']],
    ['null', null],
    ['string', 'mem=1248G'],
  ])('rejects %s', (_label, value) => {
    expect(isRamParams(value)).toBe(false);
  });
});
