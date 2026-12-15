import { describe, expect, it, vi } from 'vitest';
import { isAcceptableDatacenterCidr, parseDatacenterSubnets } from '../constants';

describe('parseDatacenterSubnets', () => {
  it('keeps valid v4 and v6 CIDRs, trimming whitespace and skipping empty entries', () => {
    const warn = vi.fn();
    expect(parseDatacenterSubnets(' 203.0.113.0/24, ,10.0.0.0/8,2001:db8::/32 ', warn)).toEqual([
      '203.0.113.0/24',
      '10.0.0.0/8',
      '2001:db8::/32',
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('is empty for an unset or blank value, with no warning', () => {
    const warn = vi.fn();
    expect(parseDatacenterSubnets(undefined, warn)).toEqual([]);
    expect(parseDatacenterSubnets('', warn)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['any'],
    ['0.0.0.0/0'],
    ['::/0'],
    ['10.0.0.0/7'],
    ['2001::/15'],
    ['203.0.113.0'],
    ['203.0.113.0/33'],
    ['2001:db8::/129'],
    ['203.0.113.0/'],
    ['203.0.113.0/24/24'],
    ['300.0.113.0/24'],
    ['not-a-cidr/24'],
    ['fe80::1%eth0/64'],
    ['203.0.113.0/-1'],
    ['203.0.113.0/0x18'],
  ])('rejects %s', (entry) => {
    expect(isAcceptableDatacenterCidr(entry)).toBe(false);
  });

  it('drops invalid entries with a warning that names the index and never the value', () => {
    const warn = vi.fn();
    const raw = 'bad-entry-secret,203.0.113.0/24,0.0.0.0/0';
    expect(parseDatacenterSubnets(raw, warn)).toEqual(['203.0.113.0/24']);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toContain('entry 0');
    expect(warn.mock.calls[1]?.[0]).toContain('entry 2');
    for (const [message] of warn.mock.calls) {
      expect(message).not.toContain('bad-entry-secret');
      expect(message).not.toContain('0.0.0.0');
    }
  });

  it('reports the raw comma-position, not the post-filter position, when a blank precedes an invalid entry', () => {
    // Before the rawIndex fix, ',bad,10.0.0.0/8,0.0.0.0/0' would have warned 'entry 0' and 'entry 2'
    // (positions after .filter(Boolean)). With rawIndex it correctly reports 1 and 3.
    const warn = vi.fn();
    expect(parseDatacenterSubnets(',bad,10.0.0.0/8,0.0.0.0/0', warn)).toEqual(['10.0.0.0/8']);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toContain('entry 1');
    expect(warn.mock.calls[1]?.[0]).toContain('entry 3');
  });

  it('accepts the shortest allowed prefix of each family', () => {
    expect(isAcceptableDatacenterCidr('10.0.0.0/8')).toBe(true);
    expect(isAcceptableDatacenterCidr('2001::/16')).toBe(true);
  });
});
