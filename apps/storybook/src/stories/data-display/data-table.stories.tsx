import { Badge } from '@repo/ui/components/badge';
import {
  DataTable,
  DataTableSelectColumn,
  DataTableSortHeader,
  dataTableSelectColumn,
} from '@repo/ui/components/data-table';
import type { Meta, StoryObj } from '@storybook/react-vite';
import type { ColumnDef } from '@tanstack/react-table';

import { people, personStatusVariant, type Person } from '../../lib/fixtures';

// Pin the generic so meta args typecheck against Person rows.
const PersonDataTable = DataTable<Person, unknown>;

const columns: ColumnDef<Person>[] = [
  DataTableSelectColumn as ColumnDef<Person>,
  {
    accessorKey: 'name',
    header: ({ column }) => <DataTableSortHeader column={column} label="Name" />,
  },
  { accessorKey: 'email', header: 'Email', size: 220 },
  {
    accessorKey: 'role',
    header: 'Role',
    filterFn: (row, id, value: string[]) => value.length === 0 || value.includes(row.getValue(id)),
  },
  {
    accessorKey: 'status',
    header: 'Status',
    filterFn: (row, id, value: string[]) => value.length === 0 || value.includes(row.getValue(id)),
    cell: ({ row }) => (
      <Badge size="sm" variant={personStatusVariant[row.original.status]}>
        {row.original.status}
      </Badge>
    ),
  },
];

// DataTable persists search/filters/page size to localStorage keyed by `name`,
// so every story gets its own unique name.
const meta = {
  title: 'Data Display/DataTable',
  component: PersonDataTable,
  parameters: { layout: 'padded' },
  args: {
    columns,
    data: people,
    name: 'sb-dt-default',
    enablePagination: true,
  },
} satisfies Meta<typeof PersonDataTable>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const WithFilters: Story = {
  args: {
    name: 'sb-dt-filters',
    searchableColumns: [
      { id: 'name', title: 'Name' },
      { id: 'email', title: 'Email' },
    ],
    filters: [
      {
        id: 'role',
        label: 'Role',
        options: [
          { label: 'Admin', value: 'Admin' },
          { label: 'Member', value: 'Member' },
          { label: 'Viewer', value: 'Viewer' },
        ],
      },
      {
        id: 'status',
        label: 'Status',
        options: [
          { label: 'Active', value: 'active' },
          { label: 'Invited', value: 'invited' },
          { label: 'Disabled', value: 'disabled' },
        ],
      },
    ],
  },
};

export const Empty: Story = {
  args: {
    name: 'sb-dt-empty',
    data: [],
    emptyMessage: 'No members yet. Invite someone to get started.',
  },
};

function gatedSelectionLabel(status: Person['status']): string {
  if (status === 'invited') return 'Invited members cannot be selected';
  if (status === 'disabled') return 'Disabled members cannot be selected';
  return 'Row cannot be selected';
}

const gatedSelectionColumns: ColumnDef<Person>[] = [
  dataTableSelectColumn<Person>({
    disabledRowLabel: (row) => gatedSelectionLabel(row.original.status),
  }),
  ...columns.filter((column) => column !== (DataTableSelectColumn as ColumnDef<Person>)),
];

// Only active members can be selected: invited and disabled rows show a disabled
// checkbox with a reason, and the header checkbox disables when no visible row is selectable.
export const GatedRowSelection: Story = {
  args: {
    name: 'sb-dt-gated-row-selection',
    columns: gatedSelectionColumns,
    enableRowSelection: (row) => row.original.status === 'active',
  },
};
