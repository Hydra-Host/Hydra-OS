import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { formatTriggerLabel } from '../../lib/time-zone';
import { TimeConversion } from '../time-conversion';

// UTC+14 all year, so noon UTC is already the next calendar day locally.
beforeAll(() => {
  vi.stubEnv('TZ', 'Pacific/Kiritimati');
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const noonUtc = new Date('2026-01-01T12:00:00.000Z');

function conversionCard() {
  const heading = screen.getByText('Time conversion');
  if (!heading.parentElement) throw new Error('conversion card has no body');
  return within(heading.parentElement);
}

describe('TimeConversion', () => {
  it('shows a dash for a missing or invalid time', () => {
    const { rerender } = render(<TimeConversion value={null} />);
    expect(screen.getByText('—')).toBeInTheDocument();
    rerender(<TimeConversion value={new Date('nope')} />);
    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('shows the time in the computer zone and UTC on hover', () => {
    render(<TimeConversion value={noonUtc} />);
    const trigger = screen.getByRole('button', { name: formatTriggerLabel(noonUtc, 'Pacific/Kiritimati') });
    fireEvent.mouseEnter(trigger);
    const card = conversionCard();
    card.getByText('GMT+14 · Your computer');
    card.getByText('2:00 AM');
    card.getByText('Jan 2, 2026');
    card.getByRole('img', { name: 'next day' });
    card.getByText('UTC');
    card.getByText('12:00 PM');
    card.getByText('Jan 1, 2026');
  });

  it('opens on keyboard focus', () => {
    render(<TimeConversion value={noonUtc} />);
    const trigger = screen.getByRole('button');
    const matches = trigger.matches.bind(trigger);
    vi.spyOn(trigger, 'matches').mockImplementation((selector) =>
      selector === ':focus-visible' ? true : matches(selector),
    );
    fireEvent.focus(trigger);
    conversionCard().getByText('12:00 PM');
  });

  it('stays closed when Escape returns focus to it', async () => {
    render(<TimeConversion value={noonUtc} />);
    const trigger = screen.getByRole('button');
    const matches = trigger.matches.bind(trigger);
    vi.spyOn(trigger, 'matches').mockImplementation((selector) =>
      selector === ':focus-visible' ? true : matches(selector),
    );
    fireEvent.focus(trigger);
    conversionCard();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText('Time conversion')).toBeNull());
    fireEvent.focus(trigger);
    expect(screen.queryByText('Time conversion')).toBeNull();
  });

  it('stays closed when a pointer focuses it', () => {
    render(<TimeConversion value={noonUtc} />);
    const trigger = screen.getByRole('button');
    const matches = trigger.matches.bind(trigger);
    vi.spyOn(trigger, 'matches').mockImplementation((selector) =>
      selector === ':focus-visible' ? false : matches(selector),
    );
    fireEvent.focus(trigger);
    expect(screen.queryByText('Time conversion')).toBeNull();
  });

  it('keeps clicks away from the surrounding row', () => {
    const onRowClick = vi.fn();
    render(
      <div onClick={onRowClick}>
        <TimeConversion value={noonUtc} />
      </div>,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(onRowClick).not.toHaveBeenCalled();
  });
});
