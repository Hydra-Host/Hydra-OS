import { fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { OffsetPagination } from '../offset-pagination';

function renderPagination(props: Partial<ComponentProps<typeof OffsetPagination>> = {}) {
  const onOffsetChange = vi.fn();
  render(
    <OffsetPagination
      offset={0}
      shown={25}
      total={60}
      pageSize={25}
      isBusy={false}
      onOffsetChange={onOffsetChange}
      {...props}
    />,
  );
  return {
    onOffsetChange,
    previous: screen.getByRole('button', { name: /Previous/ }),
    next: screen.getByRole('button', { name: /Next/ }),
  };
}

describe('OffsetPagination', () => {
  it('describes the visible range with an optional noun', () => {
    renderPagination({ offset: 50, shown: 10, noun: 'invoices' });
    expect(screen.getByText('Showing 51–60 of 60 invoices')).toBeInTheDocument();
  });

  it('shows no range for an empty list', () => {
    renderPagination({ total: 0, shown: 0 });
    expect(screen.getByText('Showing 0 of 0')).toBeInTheDocument();
  });

  it('shows no range for an empty page past the first', () => {
    renderPagination({ offset: 25, shown: 0 });
    expect(screen.getByText('Showing 0 of 60')).toBeInTheDocument();
  });

  it('disables Previous on the first page and moves forward one page', () => {
    const { previous, next, onOffsetChange } = renderPagination();
    expect(previous).toBeDisabled();
    fireEvent.click(next);
    expect(onOffsetChange).toHaveBeenCalledWith(25);
  });

  it('disables Next on the last page and never goes below zero', () => {
    const { previous, next, onOffsetChange } = renderPagination({ offset: 50, shown: 10, pageSize: 60 });
    expect(next).toBeDisabled();
    fireEvent.click(previous);
    expect(onOffsetChange).toHaveBeenCalledWith(0);
  });

  it('disables both buttons while busy', () => {
    const { previous, next } = renderPagination({ offset: 25, isBusy: true });
    expect(previous).toBeDisabled();
    expect(next).toBeDisabled();
  });
});
