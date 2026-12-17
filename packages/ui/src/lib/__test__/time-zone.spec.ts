import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  browserTimeZone,
  computerZoneName,
  dayShift,
  formatClock,
  formatMonthDay,
  formatTriggerLabel,
  formatZoneDate,
  timeZoneAbbreviation,
  utcOffsetLabel,
  utcWallToZonedWall,
  zonedWallToUtcWall,
} from '../time-zone';

// UTC+14 all year, so a local calendar day differs from UTC for half of every day.
beforeAll(() => {
  vi.stubEnv('TZ', 'Pacific/Kiritimati');
});
afterAll(() => {
  vi.unstubAllEnvs();
});

describe('time zone conversion', () => {
  it('uses the browser zone and labels its current offset', () => {
    expect(browserTimeZone()).toBe('Pacific/Kiritimati');
    expect(utcOffsetLabel(new Date('2026-01-01T00:00:00.000Z'), 'UTC')).toBe('UTC');
    expect(utcOffsetLabel(new Date('2026-01-01T00:00:00.000Z'), 'Pacific/Kiritimati')).toBe('UTC+14');
    expect(utcOffsetLabel(new Date('2026-07-01T20:00:00.000Z'), 'America/New_York')).toBe('UTC-4');
    expect(utcOffsetLabel(new Date('2026-01-15T21:00:00.000Z'), 'America/New_York')).toBe('UTC-5');
    expect(utcOffsetLabel(new Date('2026-06-01T00:00:00.000Z'), 'Asia/Kolkata')).toBe('UTC+5:30');
  });

  it('converts a UTC wall and an instant between UTC and a local zone', () => {
    expect(utcWallToZonedWall('2026-11-01T09:30', 'UTC')).toBe('2026-11-01T09:30');
    expect(utcWallToZonedWall('2026-11-01T09:30', 'Pacific/Kiritimati')).toBe('2026-11-01T23:30');
    expect(zonedWallToUtcWall('2026-11-01T09:30', 'UTC')).toBe('2026-11-01T09:30');
    expect(zonedWallToUtcWall('2026-11-01T09:30', 'Pacific/Kiritimati')).toBe('2026-10-31T19:30');
    expect(zonedWallToUtcWall('', 'Pacific/Kiritimati')).toBe('');
    expect(zonedWallToUtcWall('not-a-time', 'UTC')).toBeNull();
  });

  it('keeps daylight-saving offsets and rejects a missing civil time', () => {
    expect(zonedWallToUtcWall('2026-07-01T16:00', 'America/New_York')).toBe('2026-07-01T20:00');
    expect(zonedWallToUtcWall('2026-01-15T16:00', 'America/New_York')).toBe('2026-01-15T21:00');
    expect(utcWallToZonedWall('2026-07-01T20:00', 'America/New_York')).toBe('2026-07-01T16:00');
    // 01:30 happens twice on the fall-back day. The earlier offset is kept.
    expect(zonedWallToUtcWall('2026-11-01T01:30', 'America/New_York')).toBe('2026-11-01T05:30');
    expect(zonedWallToUtcWall('2026-03-08T02:30', 'America/New_York')).toBeNull();
  });

  it('formats UTC without a local shift and local time with the zone', () => {
    const instant = new Date('2026-01-01T12:00:00.000Z');
    expect(formatZoneDate(instant, 'UTC')).toBe('Jan 1, 2026');
    expect(formatZoneDate(instant, 'UTC', 'long')).toBe('January 1, 2026');
    expect(formatZoneDate(instant, 'Pacific/Kiritimati')).toBe('Jan 2, 2026, 02:00');
    expect(formatZoneDate(null, 'UTC')).toBe('—');
  });

  it('names the computer zone and marks a calendar day that differs from UTC', () => {
    const midnight = new Date('2026-01-01T00:00:00.000Z');
    const noon = new Date('2026-01-01T12:00:00.000Z');
    const summer = new Date('2026-07-01T20:00:00.000Z');
    const now = new Date('2026-10-07T12:00:00.000Z');
    expect(timeZoneAbbreviation(midnight, 'Pacific/Kiritimati')).toBe('GMT+14');
    expect(timeZoneAbbreviation(midnight, 'America/Denver')).toBe('MST');
    expect(timeZoneAbbreviation(summer, 'America/Denver')).toBe('MDT');
    expect(computerZoneName(summer, 'America/Denver')).toBe('MDT · Your computer');
    expect(dayShift(midnight, 'Pacific/Kiritimati')).toBeNull();
    expect(dayShift(noon, 'Pacific/Kiritimati')).toBe('next');
    expect(dayShift(midnight, 'America/Denver')).toBe('previous');
    expect(formatClock(noon, 'UTC')).toBe('12:00 PM');
    expect(formatClock(noon, 'Pacific/Kiritimati')).toBe('2:00 AM');
    expect(formatMonthDay(noon, 'UTC', true)).toBe('Jan 1, 2026');
    expect(formatMonthDay(noon, 'Pacific/Kiritimati', true)).toBe('Jan 2, 2026');
    expect(formatTriggerLabel(noon, 'UTC', now)).toBe('Jan 1, 12:00 PM');
    expect(formatTriggerLabel(new Date('2027-07-01T00:00:00.000Z'), 'UTC', now)).toBe('Jul 1, 2027, 12:00 AM');
  });
});
