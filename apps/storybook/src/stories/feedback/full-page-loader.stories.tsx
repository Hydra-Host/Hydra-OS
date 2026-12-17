import { FullPageLoader } from '@repo/ui/components/full-page-loader';
import type { Meta, StoryObj } from '@storybook/react-vite';

const meta = {
  title: 'Feedback/Full Page Loader',
  component: FullPageLoader,
  args: { label: 'Checking secure session' },
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof FullPageLoader>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
