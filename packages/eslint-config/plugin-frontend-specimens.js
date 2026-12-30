// import specifiers that the plugin frontend lint rule and the build guard must treat the same way.
export const REJECTED_IMPORTS = Object.freeze([
  '@/lib/api',
  '~/lib/api',
  'node:fs',
  'node:fs/promises',
  '@repo/database',
  '@repo/database/extensions/mac-address',
  '@repo/active-record',
  '@hydrahost/plugin-sdk/testing',
]);

export const ALLOWED_IMPORTS = Object.freeze([
  '@repo/ui/components/button',
  '@repo/database/enums',
  '@hydrahost/plugin-sdk',
  './local',
  'react',
]);
