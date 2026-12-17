import { Callout } from '@repo/ui/components/callout';
import type { Meta, StoryObj } from '@storybook/react-vite';

const meta = {
  title: 'Feedback/Callout',
  component: Callout,
  args: { children: 'The payment provider rejected the card.' },
  argTypes: {
    tone: { control: 'select', options: ['danger', 'success', 'info', 'warning'] },
    icon: { control: 'boolean' },
  },
} satisfies Meta<typeof Callout>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: (args) => <Callout {...args} className="w-96" />,
};

export const Tones: Story = {
  render: () => (
    <div className="flex w-96 flex-col gap-3">
      <Callout tone="danger">The payment provider rejected the card.</Callout>
      <Callout tone="success">Billing terms saved.</Callout>
      <Callout tone="warning">This invoice is due in 2 days.</Callout>
      <Callout tone="info">Changes apply to the next billing period.</Callout>
    </div>
  ),
};

export const WithoutIcon: Story = {
  render: () => (
    <div className="flex w-96 flex-col gap-3">
      <Callout icon={false}>We could not sign you in. Check your email and password.</Callout>
      <Callout tone="info" icon={false} role="status">
        Check your inbox for a sign-in link.
      </Callout>
    </div>
  ),
};
