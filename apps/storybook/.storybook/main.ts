import type { StorybookConfig } from '@storybook/react-vite';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';

import { inheritedPropsPlugin } from './component-props';

const config: StorybookConfig = {
  framework: '@storybook/react-vite',
  stories: ['../src/docs/**/*.mdx', '../src/stories/**/*.stories.@(ts|tsx)'],
  addons: [
    '@storybook/addon-docs',
    '@storybook/addon-a11y',
    // Must precede addon-mcp: it wraps the /mcp reply to prepend the teaching instructions.
    path.join(import.meta.dirname, 'mcp-teaching.ts'),
    '@storybook/addon-mcp',
    path.join(import.meta.dirname, 'component-props.ts'),
  ],
  // Components manifest feeds the MCP docs toolset (docs-list / docs-show) at /mcp.
  features: { componentsManifest: true },
  typescript: { reactDocgen: 'react-docgen' },
  async viteFinal(config) {
    const { mergeConfig } = await import('vite');
    return mergeConfig(config, {
      plugins: [tailwindcss(), inheritedPropsPlugin()],
      optimizeDeps: {
        // CJS dep of @base-ui/utils reached through the source-linked @repo/ui;
        // without prebundling, dev serves it raw and named ESM imports fail.
        include: ['use-sync-external-store/shim', 'use-sync-external-store/shim/with-selector'],
      },
    });
  },
};

export default config;
