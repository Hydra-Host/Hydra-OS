// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the operator file imports this source by path; a reference joins its program under any module resolution
/// <reference path="./config-env.generated.d.ts" />
import type { ExactEntry, PluginEntry } from '@hydrahost/plugin-sdk';

import type { HydraosConfig, PluginManagement } from './hydraos-config.js';

export type { HydraosConfig, HydraosPluginEntry } from './hydraos-config.js';

export function defineConfig<E extends PluginEntry>(config: {
  extends?: string[];
  management?: PluginManagement;
  plugins?: readonly ExactEntry<E>[];
  bind?: Record<string, string | Record<string, string>>;
  prefer?: Record<string, string[]>;
  grants?: Record<string, string[]>;
}): HydraosConfig {
  return { ...config, plugins: config.plugins === undefined ? undefined : [...config.plugins] };
}
