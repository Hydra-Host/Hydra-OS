// the attention list shows each item with its level, and opens the plugin of an item, from plain props.
import { attentionItems } from '@repo/api-client';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { AttentionList } from '../attention';
import { STATUS } from './status-fixture';

describe('AttentionList', () => {
  it('shows each item with its level, worst first', () => {
    render(<AttentionList items={attentionItems(STATUS)} />);

    const items = screen.getAllByRole('listitem');
    expect(items.map((item) => within(item).getByText(/^(error|warning|note)$/).textContent)).toEqual([
      'error',
      'warning',
      'warning',
      'warning',
      'note',
    ]);
    expect(within(items[0]).getByText('geocoder-a declares db:full, which no layer grants.')).toBeInTheDocument();
    expect(screen.getByText('geocoder-b is off: not configured: token.')).toBeInTheDocument();
    expect(screen.getByText('geocoder-a does not read these settings: legacyUrl.')).toBeInTheDocument();
    expect(
      screen.getByText(
        'geocoder-c provides hydraos/geocoder/v1, which geocoder-a holds. Its other contributions stay active.',
      ),
    ).toBeInTheDocument();
  });

  it('shows a boot notice with its code', () => {
    render(<AttentionList items={attentionItems(STATUS)} />);

    const notice = screen.getByText('geocoder-c provides a contract that geocoder-a holds').closest('li');
    expect(notice).toHaveTextContent('W1');
  });

  it('opens the plugin of an item and gives a notice no button', () => {
    const onOpen = vi.fn();
    render(<AttentionList items={attentionItems(STATUS)} onOpen={onOpen} />);

    fireEvent.click(screen.getByRole('button', { name: 'Open geocoder-b' }));

    expect(onOpen).toHaveBeenCalledWith('geocoder-b');
    expect(screen.getAllByRole('button')).toHaveLength(4);
  });

  it('says so when nothing needs attention', () => {
    render(<AttentionList items={[]} />);

    expect(screen.getByText('Nothing needs attention.')).toBeInTheDocument();
  });
});
