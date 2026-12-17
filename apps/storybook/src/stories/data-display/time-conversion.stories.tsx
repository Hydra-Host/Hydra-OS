import { TimeConversion } from '@repo/ui/components/time-conversion';
import type { Meta, StoryObj } from '@storybook/react-vite';

const meta = {
  title: 'Data Display/Time Conversion',
  component: TimeConversion,
  args: { value: new Date('2026-03-14T23:30:00.000Z') },
} satisfies Meta<typeof TimeConversion>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const OtherYear: Story = {
  args: { value: new Date('2024-07-01T08:15:00.000Z') },
};

export const Missing: Story = {
  args: { value: null },
};
