import { describe, expect, it } from 'vitest';
import { compareVersions } from '../version-compare';

describe('compareVersions', () => {
  it('returns 0 for equal versions', () => {
    expect(compareVersions('2.77', '2.77')).toBe(0);
  });

  it('orders numeric segments numerically, not lexicographically', () => {
    expect(compareVersions('2.9', '2.10')).toBe(-1);
    expect(compareVersions('2.10', '2.9')).toBe(1);
  });

  it('reads missing segments as 0', () => {
    expect(compareVersions('2.77', '2.77.0')).toBe(0);
    expect(compareVersions('2.77', '2.77.1')).toBe(-1);
    expect(compareVersions('2.77.1', '2.77')).toBe(1);
  });

  it('compares the first differing segment', () => {
    expect(compareVersions('1.99.99', '2.0.0')).toBe(-1);
    expect(compareVersions('3.0', '2.99')).toBe(1);
  });

  it('falls back to string collation for a non-numeric segment', () => {
    expect(compareVersions('1.0.a', '1.0.b')).toBeLessThan(0);
    expect(compareVersions('1.0.b', '1.0.a')).toBeGreaterThan(0);
    expect(compareVersions('1.0.a', '1.0.a')).toBe(0);
  });
});
