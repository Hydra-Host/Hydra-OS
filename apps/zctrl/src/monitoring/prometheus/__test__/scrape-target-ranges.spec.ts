import { describe, expect, it } from 'vitest';

import { isRefusedScrapeTargetIpv4 } from '../scrape-target-ranges';

describe('isRefusedScrapeTargetIpv4', () => {
  it.each([
    '0.0.0.0',
    '0.255.255.255',
    '127.0.0.0',
    '127.255.255.255',
    '169.254.0.0',
    '169.254.255.255',
    '224.0.0.0',
    '239.255.255.255',
    '240.0.0.0',
    '255.255.255.255',
  ])('refuses %s', (ip) => {
    expect(isRefusedScrapeTargetIpv4(ip)).toBe(true);
  });

  it.each([
    '1.0.0.0',
    '10.0.0.0',
    '100.64.0.1',
    '126.255.255.255',
    '128.0.0.0',
    '169.253.255.255',
    '169.255.0.0',
    '172.16.0.1',
    '192.168.0.1',
    '223.255.255.255',
  ])('allows %s', (ip) => {
    expect(isRefusedScrapeTargetIpv4(ip)).toBe(false);
  });

  it.each(['', '10.0.0', '10.0.0.1.1', '010.0.0.1', '10.0.0.01', '10.0.0.256', ' 10.0.0.1', '10.0.0.1\n', '::1', 'a.b.c.d'])(
    'refuses the non-canonical string %j',
    (ip) => {
      expect(isRefusedScrapeTargetIpv4(ip)).toBe(true);
    },
  );
});
