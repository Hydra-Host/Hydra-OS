import { Table, TableBody, TableHead, TableHeader, TableRow } from '@repo/ui/components/table';
import { TableSkeleton } from '@repo/ui/components/table-skeleton';
import type { Meta, StoryObj } from '@storybook/react-vite';

const meta = {
  title: 'Data Display/Table Skeleton',
  component: TableSkeleton,
  args: { columns: 4, rows: 6 },
  render: (args) => (
    <Table className="w-[36rem]">
      <TableHeader>
        <TableRow>
          {Array.from({ length: args.columns }, (_, column) => (
            <TableHead key={column}>Column {column + 1}</TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableSkeleton {...args} />
      </TableBody>
    </Table>
  ),
} satisfies Meta<typeof TableSkeleton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const FewRows: Story = {
  args: { rows: 3 },
};
