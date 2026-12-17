import { Button } from '@repo/ui/components/button';
import { EmptyState } from '@repo/ui/components/empty-state';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { FileText, SearchX } from 'lucide-react';

const meta = {
  title: 'Feedback/Empty State',
  component: EmptyState,
  args: {
    icon: <FileText size={22} />,
    title: 'No invoices yet',
    hint: 'Invoices appear here once a contract starts billing.',
  },
} satisfies Meta<typeof EmptyState>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const WithAction: Story = {
  args: { action: <Button size="sm">Create invoice</Button> },
};

export const NoSearchResults: Story = {
  args: { icon: <SearchX size={22} />, title: 'No matches', hint: 'Try a different search term.' },
};
