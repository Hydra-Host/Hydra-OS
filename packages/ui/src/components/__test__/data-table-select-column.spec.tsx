import { render, screen, within } from '@testing-library/react';
import type { ColumnDef } from '@tanstack/react-table';
import { describe, expect, it } from 'vitest';

import { DataTable, dataTableSelectColumn } from '../data-table';

type Offer = { id: string; name: string; status: 'active' | 'cancelled' | 'expired' };

function disabledRowLabel(status: Offer['status']): string {
  if (status === 'cancelled') return 'Cancelled offers cannot be archived';
  if (status === 'expired') return 'Expired offers cannot be archived';
  return 'Row cannot be selected';
}

const defaultColumns: ColumnDef<Offer>[] = [
  dataTableSelectColumn<Offer>(),
  { accessorKey: 'name', header: 'Name' },
  { accessorKey: 'status', header: 'Status' },
];

const labeledColumns: ColumnDef<Offer>[] = [
  dataTableSelectColumn<Offer>({
    disabledRowLabel: (row) => disabledRowLabel(row.original.status),
  }),
  { accessorKey: 'name', header: 'Name' },
  { accessorKey: 'status', header: 'Status' },
];

const mixed: Offer[] = [
  { id: '1', name: 'Ashburn h200', status: 'active' },
  { id: '2', name: 'Reykjavik b300', status: 'cancelled' },
  { id: '3', name: 'Oslo h100', status: 'expired' },
];

const noneSelectable: Offer[] = mixed.map((offer) => ({ ...offer, status: 'cancelled' }));

function renderTable(data: Offer[], columns: ColumnDef<Offer>[] = labeledColumns) {
  return render(
    <DataTable
      columns={columns}
      data={data}
      name="test-dt-select-gating"
      enableRowSelection={(row) => row.original.status === 'active'}
    />,
  );
}

describe('dataTableSelectColumn with enableRowSelection', () => {
  it('disables the checkbox and uses the default label when no custom label is given', () => {
    renderTable(mixed, defaultColumns);
    expect(screen.getByRole('checkbox', { name: 'Select row' })).not.toHaveAttribute('aria-disabled', 'true');
    const blocked = screen.getAllByRole('checkbox', { name: 'Row cannot be selected' });
    expect(blocked).toHaveLength(2);
    for (const checkbox of blocked) {
      expect(checkbox).toHaveAttribute('aria-disabled', 'true');
      expect(checkbox).toHaveAttribute('title', 'Row cannot be selected');
    }
  });

  it('uses a per-row disabled label as the aria-label and title', () => {
    renderTable(mixed);
    expect(screen.getByRole('checkbox', { name: 'Select row' })).not.toHaveAttribute('title');

    const cancelled = screen.getByRole('checkbox', { name: 'Cancelled offers cannot be archived' });
    expect(cancelled).toHaveAttribute('aria-disabled', 'true');
    expect(cancelled).toHaveAttribute('title', 'Cancelled offers cannot be archived');
    expect(cancelled.closest('span')).toHaveAttribute('title', 'Cancelled offers cannot be archived');

    const expired = screen.getByRole('checkbox', { name: 'Expired offers cannot be archived' });
    expect(expired).toHaveAttribute('aria-disabled', 'true');
    expect(expired).toHaveAttribute('title', 'Expired offers cannot be archived');
    expect(expired.closest('span')).toHaveAttribute('title', 'Expired offers cannot be archived');
  });

  it('keeps the header checkbox enabled while at least one row is selectable', () => {
    renderTable(mixed);
    expect(screen.getByRole('checkbox', { name: 'Select all' })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('disables the header checkbox when no row is selectable', () => {
    renderTable(noneSelectable);
    expect(screen.getByRole('checkbox', { name: 'Select all' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByRole('checkbox', { name: 'Select row' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('checkbox', { name: 'Cancelled offers cannot be archived' })).toHaveLength(3);
  });

  it('places each row checkbox in its own row', () => {
    renderTable(mixed);
    const rows = screen.getAllByRole('row');
    const ashburn = rows.find((row) => within(row).queryByText('Ashburn h200'));
    const reykjavik = rows.find((row) => within(row).queryByText('Reykjavik b300'));
    expect(ashburn && within(ashburn).getByRole('checkbox', { name: 'Select row' })).toBeTruthy();
    expect(
      reykjavik && within(reykjavik).getByRole('checkbox', { name: 'Cancelled offers cannot be archived' }),
    ).toBeTruthy();
  });
});
