import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import { Table, TableBody } from '../table';
import { TableSkeleton } from '../table-skeleton';

function renderInTable(element: ReactNode) {
  return render(
    <Table>
      <TableBody>{element}</TableBody>
    </Table>,
  );
}

describe('TableSkeleton', () => {
  it('renders six hidden rows by default with one cell per column', () => {
    const { container } = renderInTable(<TableSkeleton columns={4} />);
    const rows = container.querySelectorAll('tbody tr');
    expect(rows).toHaveLength(6);
    rows.forEach((row) => {
      expect(row).toHaveAttribute('aria-hidden', 'true');
      expect(row.querySelectorAll('td')).toHaveLength(4);
    });
  });

  it('honours the row count and widens the first column', () => {
    const { container } = renderInTable(<TableSkeleton columns={2} rows={3} />);
    expect(container.querySelectorAll('tbody tr')).toHaveLength(3);
    const [first, second] = container.querySelectorAll('tbody tr:first-child td > div');
    expect(first).toHaveClass('w-[70%]');
    expect(second).toHaveClass('w-[45%]');
  });
});
