import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { componentProps, experimental_manifests } from './component-props';

const UI = join(import.meta.dirname, '../../../packages/ui/src/components');

describe('componentProps', () => {
  it('names the props that a component takes from a variant helper', () => {
    const { Button } = componentProps(join(UI, 'button.tsx'));
    expect(Object.keys(Button ?? {}).sort()).toEqual(['asChild', 'size', 'variant']);
    expect(Button?.variant?.tsType.name).toContain('"destructive"');
  });

  it('names the props that a component takes from a library and leaves out the DOM attributes', () => {
    const { Progress } = componentProps(join(UI, 'progress.tsx'));
    expect(Object.keys(Progress ?? {})).toEqual(expect.arrayContaining(['className', 'max', 'value']));
    expect(Object.keys(Progress ?? {})).not.toContain('onClick');
  });
});

describe('experimental_manifests', () => {
  it('replaces the docs of a sibling component and keeps the default values of its own', () => {
    const manifests = experimental_manifests({
      components: {
        components: {
          button: {
            name: 'Button',
            import: "import { Button } from '@repo/ui/components/button';",
            reactDocgen: { actualName: 'Button', props: { asChild: { defaultValue: { value: 'false' } } } },
          },
          skeleton: {
            name: 'TableSkeleton',
            import: "import { TableSkeleton } from '@repo/ui/components/table-skeleton';",
            error: { name: 'No component definition found' },
          },
          chip: {
            name: 'LinkChip',
            import: "import { ChipsAsText, LinkChip } from '@repo/ui/components/link-chip';",
            reactDocgen: { actualName: 'ChipsAsText', props: { enabled: {} } },
          },
        },
      },
    });
    const { button, chip, skeleton } = manifests.components?.components ?? {};
    expect(button?.reactDocgen?.props?.asChild).toEqual({ defaultValue: { value: 'false' } });
    expect(Object.keys(button?.reactDocgen?.props ?? {})).toContain('variant');
    expect(Object.keys(skeleton?.reactDocgen?.props ?? {}).sort()).toEqual(['columns', 'rows']);
    expect(skeleton?.error).toBeUndefined();
    expect(Object.keys(chip?.reactDocgen?.props ?? {})).toEqual(expect.arrayContaining(['icon', 'label', 'to']));
    expect(chip?.reactDocgen?.props).not.toHaveProperty('enabled');
  });
});
