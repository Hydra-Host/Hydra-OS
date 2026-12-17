import { type MetadataField, MetadataEditor, MetadataList, metadataFrom } from '@repo/ui/components/metadata-editor';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { fn } from 'storybook/test';

const meta = {
  title: 'Forms/Metadata Editor',
  component: MetadataEditor,
  args: {
    id: 'metadata',
    label: 'Metadata',
    fields: [
      { key: 'region', value: 'eu-west' },
      { key: 'cost-center', value: 'ops-42' },
    ],
    onChange: fn(),
  },
  render: function Render(args) {
    const [fields, setFields] = useState<MetadataField[]>(args.fields);
    return (
      <div className="flex w-[28rem] flex-col gap-4">
        <MetadataEditor
          {...args}
          fields={fields}
          onChange={(next) => {
            args.onChange(next);
            setFields(next);
          }}
        />
        <MetadataList metadata={metadataFrom(fields)} empty />
      </div>
    );
  },
} satisfies Meta<typeof MetadataEditor>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Empty: Story = {
  args: { fields: [] },
};
