import { StatCard } from '@repo/ui/components/stat-card';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { Building2, FileText } from 'lucide-react';
import { fn } from 'storybook/test';

const meta = {
  title: 'Data Display/Stat Card',
  component: StatCard,
  args: { icon: <Building2 size={20} />, label: 'Organizations', count: 1204 },
} satisfies Meta<typeof StatCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Clickable: Story = {
  args: { icon: <FileText size={20} />, label: 'Invoices', count: 87, eyebrow: 'LAST 30 DAYS', onClick: fn() },
};

export const Loading: Story = {
  args: { isLoading: true },
};

export const Unknown: Story = {
  args: { count: null },
};
