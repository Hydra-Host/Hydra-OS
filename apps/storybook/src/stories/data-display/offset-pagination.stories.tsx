import { OffsetPagination } from '@repo/ui/components/offset-pagination';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { fn } from 'storybook/test';

const meta = {
  title: 'Data Display/Offset Pagination',
  component: OffsetPagination,
  args: { offset: 0, shown: 25, total: 132, pageSize: 25, noun: 'invoices', isBusy: false, onOffsetChange: fn() },
  render: function Render(args) {
    const [offset, setOffset] = useState(args.offset);
    const shown = Math.min(args.pageSize, args.total - offset);
    return (
      <OffsetPagination
        {...args}
        offset={offset}
        shown={shown}
        onOffsetChange={(next) => {
          args.onOffsetChange(next);
          setOffset(next);
        }}
      />
    );
  },
} satisfies Meta<typeof OffsetPagination>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Busy: Story = {
  args: { offset: 25, isBusy: true },
};

export const SinglePage: Story = {
  args: { shown: 12, total: 12 },
};

export const Empty: Story = {
  args: { total: 0 },
};
