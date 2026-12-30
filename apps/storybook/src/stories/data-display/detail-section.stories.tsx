import { Badge } from '@repo/ui/components/badge';
import { DetailSection, SummaryRow } from '@repo/ui/components/detail-section';
import { Chip } from '@repo/ui/components/link-chip';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { Clock, Cpu, MapPin } from 'lucide-react';
import { expect } from 'storybook/test';

const meta = {
  title: 'Data Display/DetailSection',
  component: SummaryRow,
  args: { label: 'Name', children: 'gpu-node-014' },
  parameters: {
    docs: {
      description: {
        component:
          '`SummaryRow` is the label/value row every detail card and side sheet uses; `null` or `undefined` children render the em dash. `DetailSection` groups rows under a rule and an uppercase icon title in side sheets.',
      },
    },
  },
  decorators: [(Story) => <div className="w-[420px]">{Story()}</div>],
} satisfies Meta<typeof SummaryRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Rows: Story = {
  render: () => (
    <>
      <SummaryRow label="Name">gpu-node-014</SummaryRow>
      <SummaryRow label="Status">
        <Badge variant="success">Active</Badge>
      </SummaryRow>
      <SummaryRow label="Height">42U</SummaryRow>
    </>
  ),
};

export const NullFallback: Story = {
  render: () => (
    <>
      <SummaryRow label="Description">{null}</SummaryRow>
      <SummaryRow label="Serial" nullFallback="not recorded">
        {undefined}
      </SummaryRow>
    </>
  ),
};

export const LongValues: Story = {
  render: () => (
    <div className="w-72 px-2">
      <SummaryRow label="Device Model">
        <Chip icon={Cpu} label="PowerEdge XE9680 Rack Server Extended" secondary="6U" />
      </SummaryRow>
      <SummaryRow label="Key fingerprint">70027c4095f1aff53051a679915f792ef47cdb3d04aeb1bc93c46e66</SummaryRow>
    </div>
  ),
  play: async ({ canvas }) => {
    for (const value of canvas.getAllByRole('definition')) {
      const row = value.parentElement;
      await expect(row?.scrollWidth).toBe(row?.clientWidth);
    }
  },
};

export const Sections: Story = {
  render: () => (
    <div className="space-y-4">
      <DetailSection icon={MapPin} title="Location">
        <SummaryRow label="Region">US East</SummaryRow>
        <SummaryRow label="Timezone">America/New_York</SummaryRow>
      </DetailSection>
      <DetailSection icon={Clock} title="Timestamps">
        <SummaryRow label="Created">Mar 18, 2026, 2:05 PM</SummaryRow>
        <SummaryRow label="Updated">Sep 1, 2026, 9:30 AM</SummaryRow>
      </DetailSection>
    </div>
  ),
};
