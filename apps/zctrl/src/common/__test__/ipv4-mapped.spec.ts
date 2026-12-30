import { describe, expect, it } from 'vitest';

import { stripV4MappedPrefix } from '../ipv4-mapped.js';

describe('stripV4MappedPrefix', () => {
  it('strips only a v4-mapped prefix wrapping a valid IPv4 address', () => {
    expect(stripV4MappedPrefix('::ffff:10.9.0.210')).toBe('10.9.0.210');
    expect(stripV4MappedPrefix('::FFFF:10.9.0.210')).toBe('10.9.0.210');
    expect(stripV4MappedPrefix('10.9.0.210')).toBe('10.9.0.210');
    expect(stripV4MappedPrefix('::ffff:abcd')).toBe('::ffff:abcd');
  });
});
