import { describe, expect, it } from 'vitest';
import { SCAN_FAILURE_REASON_LIST, SCAN_FAILURE_REASONS, scanFailureSpec } from '..';

describe('SCAN_FAILURE_REASONS', () => {
  it('gives every reason a title and a remedy', () => {
    for (const spec of Object.values(SCAN_FAILURE_REASONS)) {
      expect(spec.title.length).toBeGreaterThan(0);
      expect(spec.remedy.length).toBeGreaterThan(20);
    }
  });

  it('names the three zctrl codes, the two hub codes and unknown', () => {
    expect(Object.keys(SCAN_FAILURE_REASONS).sort()).toEqual([
      'bridge_failed',
      'discovery_timeout',
      'expired',
      'nmap_failed',
      'subnet_too_broad',
      'unknown',
    ]);
  });

  it('returns the registry entry for a known reason', () => {
    expect(scanFailureSpec('discovery_timeout').title).toBe('Host discovery timed out');
  });

  it('throws on an unknown reason rather than returning undefined', () => {
    // @ts-expect-error exercising the runtime guard
    expect(() => scanFailureSpec('nope')).toThrow('unknown scan failure reason');
  });
});

describe('SCAN_FAILURE_REASON_LIST', () => {
  it('names every registry key once', () => {
    expect([...SCAN_FAILURE_REASON_LIST].sort()).toEqual(Object.keys(SCAN_FAILURE_REASONS).sort());
    expect(new Set(SCAN_FAILURE_REASON_LIST).size).toBe(SCAN_FAILURE_REASON_LIST.length);
  });
});
