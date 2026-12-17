import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ShortId } from '../short-id';

describe('ShortId', () => {
  it('shows the prefix and the last six characters', () => {
    render(<ShortId value="inv_0123456789abcdef" />);
    expect(screen.getByText('inv_…abcdef')).toBeInTheDocument();
  });

  it('shows only the tail when the id has no prefix', () => {
    render(<ShortId value="0123456789abcdef" />);
    expect(screen.getByText('…abcdef')).toBeInTheDocument();
  });

  it('keeps clicks away from the surrounding row', () => {
    const onRowClick = vi.fn();
    render(
      <div onClick={onRowClick}>
        <ShortId value="inv_0123456789abcdef" />
      </div>,
    );
    fireEvent.click(screen.getByText('inv_…abcdef'));
    expect(onRowClick).not.toHaveBeenCalled();
  });
});
