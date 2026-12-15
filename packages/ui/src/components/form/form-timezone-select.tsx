import { defaultFilter } from 'cmdk';
import type { Control, FieldValues, Path } from 'react-hook-form';
import { FormCombobox } from './form-combobox';

// Intl.supportedValuesOf omits these valid ids, and a browser on a UTC clock resolves its zone to 'UTC'.
// longGeneric for them is "GMT+00:00", and the last path segment would render as a city.
const UTC_TIMEZONES = ['UTC', 'Etc/UTC', 'GMT', 'Etc/GMT'];

const DIRECT_ZONE_LABELS: Record<string, { label: string; description: string }> = {
  UTC: { label: 'UTC', description: 'UTC' },
  GMT: { label: 'GMT', description: 'GMT' },
  'Etc/UTC': { label: 'UTC', description: 'Same zone as UTC · Etc/UTC' },
  'Etc/GMT': { label: 'GMT', description: 'Same zone as GMT · Etc/GMT' },
};

// Mid-January and mid-July sit outside DST transitions in both hemispheres.
const WINTER = new Date(Date.UTC(2024, 0, 15, 12));
const SUMMER = new Date(Date.UTC(2024, 6, 15, 12));

function zoneName(timeZone: string, date: Date, timeZoneName: 'longGeneric' | 'short'): string | undefined {
  return new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName })
    .formatToParts(date)
    .find((part) => part.type === 'timeZoneName')?.value;
}

function offsetMinutes(timeZone: string, date: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const read = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value);
  const zonedAsUtc = Date.UTC(
    read('year'),
    read('month') - 1,
    read('day'),
    read('hour'),
    read('minute'),
    read('second'),
  );
  return (zonedAsUtc - date.getTime()) / 60_000;
}

function abbreviations(timeZone: string): string {
  const winter = zoneName(timeZone, WINTER, 'short');
  const summer = zoneName(timeZone, SUMMER, 'short');
  if (winter === undefined || summer === undefined || winter === summer) return winter ?? summer ?? '';
  // The smaller offset is standard time, so CST stays before CDT south of the equator.
  const winterIsStandard = offsetMinutes(timeZone, WINTER) <= offsetMinutes(timeZone, SUMMER);
  return winterIsStandard ? `${winter}/${summer}` : `${summer}/${winter}`;
}

function cityFromZoneId(id: string): string {
  const slash = id.lastIndexOf('/');
  const segment = slash === -1 ? id : id.slice(slash + 1);
  return segment.replace(/_/g, ' ');
}

function timezoneOption(id: string): { value: string; label: string; description: string } {
  const direct = DIRECT_ZONE_LABELS[id];
  if (direct) return { value: id, label: direct.label, description: direct.description };
  const generic = zoneName(id, WINTER, 'longGeneric') ?? id;
  const abbr = abbreviations(id);
  return {
    value: id,
    label: `${generic} — ${cityFromZoneId(id)}`,
    description: abbr.length > 0 ? `${abbr} · ${id}` : id,
  };
}

const TIMEZONE_OPTIONS = [...new Set([...Intl.supportedValuesOf('timeZone'), ...UTC_TIMEZONES])]
  .sort()
  .map(timezoneOption);

/** Score IANA ids with `_` and `/` as spaces so "Port of Spain" matches America/Port_of_Spain. */
function timezoneFilter(value: string, search: string, keywords?: string[]) {
  return defaultFilter(value, search, [...(keywords ?? []), value.replace(/[_/]/g, ' ')]);
}

interface FormTimezoneSelectProps<T extends FieldValues> {
  control: Control<T>;
  name: Path<T>;
  label?: string;
  description?: string;
  disabled?: boolean;
  className?: string;
  triggerClassName?: string;
}

function FormTimezoneSelect<T extends FieldValues>({ label = 'Timezone', ...props }: FormTimezoneSelectProps<T>) {
  return (
    <FormCombobox
      {...props}
      label={label}
      options={TIMEZONE_OPTIONS}
      placeholder="Select a timezone"
      searchPlaceholder="Search timezones"
      emptyMessage="No timezones found"
      showRawValue
      allowDeselect={false}
      filter={timezoneFilter}
    />
  );
}

export { FormTimezoneSelect, TIMEZONE_OPTIONS, timezoneFilter };
