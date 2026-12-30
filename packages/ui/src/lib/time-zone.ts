// Wall clocks are `YYYY-MM-DDTHH:mm` with no offset. A UTC wall becomes an ISO instant by appending `:00.000Z`.
const WALL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

export type DayShift = 'next' | 'previous';

// Building a formatter is far slower than using one, and a table formats every row with the same few options.
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatParts(instant: Date, options: Intl.DateTimeFormatOptions) {
  const key = JSON.stringify(options);
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', options);
    formatters.set(key, formatter);
  }
  const parts = formatter.formatToParts(instant);
  return (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '';
}

export function browserTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function wallClock(instant: Date, timeZone: string) {
  const pick = formatParts(instant, {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  // Some engines still print midnight as 24 under h23.
  const hour = pick('hour') === '24' ? '00' : pick('hour');
  return `${pick('year')}-${pick('month')}-${pick('day')}T${hour}:${pick('minute')}`;
}

function wallToUtcMs(wall: string) {
  const match = WALL.exec(wall);
  if (!match) return Number.NaN;
  const [, year = '', month = '', day = '', hour = '', minute = ''] = match;
  return Date.UTC(+year, +month - 1, +day, +hour, +minute);
}

export function zoneOffsetMinutes(instant: Date, timeZone: string) {
  const zoned = wallToUtcMs(wallClock(instant, timeZone));
  const utc = wallToUtcMs(wallClock(instant, 'UTC'));
  return Math.round((zoned - utc) / 60_000);
}

export function utcOffsetLabel(instant: Date, timeZone: string) {
  if (timeZone === 'UTC') return 'UTC';
  const minutes = zoneOffsetMinutes(instant, timeZone);
  const sign = minutes >= 0 ? '+' : '-';
  const absolute = Math.abs(minutes);
  const hours = Math.floor(absolute / 60);
  const rest = absolute % 60;
  return rest === 0 ? `UTC${sign}${hours}` : `UTC${sign}${hours}:${String(rest).padStart(2, '0')}`;
}

export function timeZoneAbbreviation(instant: Date, timeZone: string) {
  if (timeZone === 'UTC') return 'UTC';
  return formatParts(instant, { timeZone, timeZoneName: 'short' })('timeZoneName') || timeZone;
}

export function computerZoneName(instant: Date, timeZone: string) {
  return `${timeZoneAbbreviation(instant, timeZone)} · Your computer`;
}

/** Whether the calendar day in `timeZone` is ahead of or behind the UTC day. */
export function dayShift(instant: Date, timeZone: string): DayShift | null {
  const localDay = wallClock(instant, timeZone).slice(0, 10);
  const utcDay = wallClock(instant, 'UTC').slice(0, 10);
  if (localDay > utcDay) return 'next';
  if (localDay < utcDay) return 'previous';
  return null;
}

export function formatClock(instant: Date, timeZone: string) {
  const pick = formatParts(instant, { timeZone, hour: 'numeric', minute: '2-digit', hour12: true });
  return `${pick('hour')}:${pick('minute')} ${pick('dayPeriod')}`;
}

export function formatMonthDay(instant: Date, timeZone: string, withYear: boolean) {
  const pick = formatParts(instant, {
    timeZone,
    month: 'short',
    day: 'numeric',
    year: withYear ? 'numeric' : undefined,
  });
  const date = `${pick('month')} ${pick('day')}`;
  return withYear ? `${date}, ${pick('year')}` : date;
}

/** Short date and time, with the year only when it is not the current one. */
export function formatTriggerLabel(instant: Date, timeZone: string, now = new Date()) {
  const year = wallClock(instant, timeZone).slice(0, 4);
  const currentYear = wallClock(now, timeZone).slice(0, 4);
  const date = formatMonthDay(instant, timeZone, year !== currentYear);
  return `${date}, ${formatClock(instant, timeZone)}`;
}

export function utcWallInstant(wall: string | null) {
  if (!wall || !WALL.test(wall)) return null;
  return new Date(`${wall}:00.000Z`);
}

export function utcWallToZonedWall(utcWall: string, timeZone: string) {
  if (!WALL.test(utcWall)) return utcWall;
  return wallClock(new Date(`${utcWall}:00.000Z`), timeZone);
}

/** Returns the UTC wall, or null when that civil time does not exist (a DST gap). */
export function zonedWallToUtcWall(wall: string, timeZone: string) {
  if (wall === '') return '';
  if (!WALL.test(wall)) return null;
  if (timeZone === 'UTC') return wall;
  const asUtc = wallToUtcMs(wall);
  const shift = (instant: number) => asUtc - zoneOffsetMinutes(new Date(instant), timeZone) * 60_000;
  // The first guess uses the offset at the wrong instant, so near a DST change it can land an hour off; a second pass
  // with the offset at that guess settles it. A wall that still does not round-trip falls in a DST gap.
  const first = shift(asUtc);
  const resolved = wallClock(new Date(first), timeZone) === wall ? first : shift(first);
  if (wallClock(new Date(resolved), timeZone) !== wall) return null;
  return new Date(resolved).toISOString().slice(0, 16);
}

export function formatZoneDate(value: Date | null, timeZone: string, dateStyle: 'long' | 'medium' | 'short' = 'short') {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return '—';
  const options: Intl.DateTimeFormatOptions =
    dateStyle === 'short' ? { month: 'short', day: 'numeric', year: 'numeric', timeZone } : { dateStyle, timeZone };
  const text = date.toLocaleDateString('en-US', options);
  if (timeZone === 'UTC') return text;
  return `${text}, ${wallClock(date, timeZone).slice(11)}`;
}
