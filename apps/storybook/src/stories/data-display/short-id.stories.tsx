import { ShortId } from '@repo/ui/components/short-id';
import type { Meta, StoryObj } from '@storybook/react-vite';

const meta = {
  title: 'Data Display/Short Id',
  component: ShortId,
  args: { value: 'inv_01JH2Y8Q3V9XK4M7T6R5P2N8BC' },
} satisfies Meta<typeof ShortId>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const WithoutPrefix: Story = {
  args: { value: '3f2b9c4e-8a1d-4e6f-9b7c-2d5a8e1f0c34' },
};
