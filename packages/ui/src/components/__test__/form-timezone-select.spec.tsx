import { act, fireEvent, render, screen } from '@testing-library/react';
import { useForm, type UseFormReturn } from 'react-hook-form';
import { afterAll, describe, expect, it, vi } from 'vitest';

// TIMEZONE_OPTIONS is built at module load, so stub Intl before the import.
const { realZoneIds } = vi.hoisted(() => {
  const realZoneIds = Intl.supportedValuesOf('timeZone');
  const originalSupportedValuesOf = Intl.supportedValuesOf.bind(Intl);
  const stubZoneIds = ['UTC', 'Etc/UTC', 'America/Chicago', 'America/Port_of_Spain'];
  vi.spyOn(Intl, 'supportedValuesOf').mockImplementation((key) =>
    key === 'timeZone' ? stubZoneIds : originalSupportedValuesOf(key),
  );
  return { realZoneIds };
});

import { FormTimezoneSelect, TIMEZONE_OPTIONS, timezoneFilter } from '../form/form-timezone-select';

Element.prototype.scrollIntoView = vi.fn();

afterAll(() => {
  vi.restoreAllMocks();
});

type Values = { timezone: string };

function missingTimezoneId() {
  const ids = new Set(TIMEZONE_OPTIONS.map((option) => option.value));
  for (const candidate of ['US/Central', 'Etc/GMT+5', '__legacy_zone__']) {
    if (!ids.has(candidate)) return candidate;
  }
  throw new Error('expected at least one timezone id outside TIMEZONE_OPTIONS');
}

function Harness({ initial, onForm }: { initial: Values; onForm: (form: UseFormReturn<Values>) => void }) {
  const form = useForm<Values>({ defaultValues: initial });
  onForm(form);
  return <FormTimezoneSelect control={form.control} name="timezone" label="Timezone" />;
}

function openTimezoneSelect(initial = 'UTC') {
  let form!: UseFormReturn<Values>;
  render(<Harness initial={{ timezone: initial }} onForm={(f) => (form = f)} />);
  fireEvent.click(screen.getByRole('combobox', { name: 'Timezone' }));
  return { form, search: screen.getByPlaceholderText('Search timezones') };
}

describe('TIMEZONE_OPTIONS', () => {
  it('keeps IANA ids as values, including the UTC/GMT ids Intl omits', () => {
    const values = TIMEZONE_OPTIONS.map((option) => option.value);
    expect(values).toEqual(
      [...new Set([...Intl.supportedValuesOf('timeZone'), 'UTC', 'Etc/UTC', 'GMT', 'Etc/GMT'])].sort(),
    );
    expect(TIMEZONE_OPTIONS.every((option) => option.value !== 'EST' && option.value !== 'CST')).toBe(true);
  });

  it.each(['UTC', 'Etc/UTC', 'GMT', 'Etc/GMT'])('offers the UTC/GMT id %s that Intl does not list', (tz) => {
    expect(TIMEZONE_OPTIONS.filter((option) => option.value === tz)).toHaveLength(1);
  });

  it('labels America/Chicago with the zone name and city, and describes both abbreviations and the id', () => {
    const chicago = TIMEZONE_OPTIONS.find((option) => option.value === 'America/Chicago');
    expect(chicago).toMatchObject({
      value: 'America/Chicago',
      label: 'Central Time — Chicago',
      description: 'CST/CDT · America/Chicago',
    });
    if (!chicago) return;
    expect(timezoneFilter(chicago.value, 'CST', [chicago.label, chicago.description])).toBeGreaterThan(0);
  });

  it('labels UTC directly, and says Etc/UTC is that same zone', () => {
    expect(TIMEZONE_OPTIONS.find((option) => option.value === 'UTC')).toMatchObject({
      label: 'UTC',
      description: 'UTC',
    });
    expect(TIMEZONE_OPTIONS.find((option) => option.value === 'Etc/UTC')).toMatchObject({
      value: 'Etc/UTC',
      label: 'UTC',
      description: 'Same zone as UTC · Etc/UTC',
    });
  });
});

describe('timezoneFilter', () => {
  it.each([
    ['Port of Spain', 'America/Port_of_Spain'],
    ['Ho Chi Minh', 'Asia/Ho_Chi_Minh'],
    ['Isle of Man', 'Europe/Isle_of_Man'],
  ])('scores %s against %s', (query, id) => {
    expect(timezoneFilter(id, query)).toBeGreaterThan(0);
  });

  it('fuzzy-matches many IANA ids for the short query UTC, including Etc/UTC', () => {
    const matches = [...new Set([...realZoneIds, 'UTC', 'Etc/UTC', 'GMT', 'Etc/GMT'])].filter(
      (id) => timezoneFilter(id, 'UTC') > 0,
    );
    expect(matches.length).toBeGreaterThan(2);
    expect(matches).toEqual(expect.arrayContaining(['UTC', 'Etc/UTC']));
  });
});

describe('FormTimezoneSelect', () => {
  it('shows a stored timezone id that is not in TIMEZONE_OPTIONS', () => {
    const missing = missingTimezoneId();
    render(<Harness initial={{ timezone: missing }} onForm={() => {}} />);
    expect(screen.getByRole('combobox', { name: 'Timezone' })).toHaveTextContent(missing);
  });

  it('forwards the field ref so setFocus lands on the trigger', async () => {
    let form!: UseFormReturn<Values>;
    render(<Harness initial={{ timezone: 'UTC' }} onForm={(f) => (form = f)} />);

    const trigger = screen.getByRole('combobox', { name: 'Timezone' });
    expect(trigger).not.toHaveFocus();

    await act(async () => {
      form.setFocus('timezone');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(trigger).toHaveFocus();
  });

  it('offers Etc/UTC from the default TIMEZONE_OPTIONS list', () => {
    openTimezoneSelect('UTC');
    expect(screen.getByRole('option', { name: /Same zone as UTC · Etc\/UTC/ })).toBeInTheDocument();
  });

  it('keeps the value when the selected timezone is clicked again', () => {
    const { form } = openTimezoneSelect('UTC');
    // data-value is unique; UTC and Etc/UTC share the visible label "UTC".
    fireEvent.click(screen.getByRole('option', { name: (_, el) => el.getAttribute('data-value') === 'UTC' }));

    expect(screen.getByRole('combobox', { name: 'Timezone' })).toHaveTextContent('UTC');
    expect(form.getValues('timezone')).toBe('UTC');
  });

  it('finds a timezone when the search uses spaces instead of slashes and underscores', () => {
    const { search } = openTimezoneSelect();

    fireEvent.change(search, { target: { value: 'Port of Spain' } });

    expect(screen.getByRole('option', { name: /Port of Spain/ })).toBeInTheDocument();
  });

  it('shows No timezones found when the search matches nothing', () => {
    const { search } = openTimezoneSelect();

    fireEvent.change(search, { target: { value: 'zzzz-not-a-zone' } });

    expect(screen.getByText('No timezones found')).toBeInTheDocument();
  });
});
