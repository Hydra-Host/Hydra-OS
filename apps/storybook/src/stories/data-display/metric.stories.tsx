import { Metric } from '@repo/ui/components/metric';
import type { Meta, StoryObj } from '@storybook/react-vite';

const meta = {
  title: 'Data Display/Metric',
  component: Metric,
  args: { value: '1,204', label: 'ACTIVE SERVERS' },
} satisfies Meta<typeof Metric>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Row: Story = {
  render: () => (
    <div className="flex gap-8">
      <Metric value="48" label="ORGANIZATIONS" />
      <Metric value="$12,480.00" label="BILLED THIS MONTH" />
      <Metric value="3" label="OVERDUE" />
    </div>
  ),
};
