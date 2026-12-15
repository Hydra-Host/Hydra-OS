import { formatShortDateTime } from '@repo/utils';
import { describe, expect, it } from 'vitest';
import { formatProvisionInstant, formatProvisionTitle } from '../deployment-provision';

const at = '2026-12-09T23:08:41.000Z';

describe('formatProvisionInstant', () => {
  it('uses the app short date-time format', () => {
    expect(formatProvisionInstant(at)).toBe(formatShortDateTime(at));
    expect(formatProvisionInstant(at)).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2}\s?[AP]M$/);
  });
});

describe('formatProvisionTitle', () => {
  it('spells out the full timestamp with seconds and the time zone', () => {
    const title = formatProvisionTitle(at);
    const zone = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
      .formatToParts(new Date(at))
      .find((part) => part.type === 'timeZoneName')?.value;

    expect(zone).toBeTruthy();
    expect(title).toContain(zone as string);
    expect(title).toMatch(/\d{1,2}:\d{2}:41/);
    expect(title).toContain('2026');
  });
});
