import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// stricter than the migrator's pattern: the purge drops the schema with CASCADE, so it touches only plugin_* names.
export const PLUGIN_SCHEMA_NAME = /^plugin_[a-z0-9_]+$/;

/** @param {{ id: string, schemaName: string | undefined, entry: { enabled: boolean } | undefined, registryRead: boolean }} target
 *  @param {{ force: boolean }} flags @returns {string | undefined} */
export function purgeRefusal(target, flags) {
  if (target.schemaName === undefined) {
    const reason = !target.registryRead
      ? 'the plugins-config registry could not be read'
      : target.entry === undefined
        ? `plugin "${target.id}" is not in the plugins-config registry`
        : `plugin "${target.id}" declares no schemaName`;
    return `Refusing to guess a schema name: ${reason}. Pass --schema-name=<name> to name the schema to drop.`;
  }
  if (!PLUGIN_SCHEMA_NAME.test(target.schemaName)) {
    return `Refusing to drop schema "${target.schemaName}": a plugin schema name must match ${PLUGIN_SCHEMA_NAME}.`;
  }
  if (!target.registryRead && !flags.force) {
    return [
      `Refusing to purge plugin "${target.id}": the plugins-config registry could not be read, so the enabled-plugin check cannot run.`,
      "  Build it with pnpm --filter @hydrahost/plugins-config build and run this purge with the hub's environment and operator file.",
      'Pass --force to skip this check.',
    ].join('\n');
  }
  if (target.entry?.enabled === true && !flags.force) {
    return [
      `Refusing to purge plugin "${target.id}": the registry reports it enabled, so a running hub may still use its schema.`,
      '  1. Disable the plugin (HYDRAOS_PLUGIN_<ID>_ENABLED=false or enabled: false in the operator file),',
      '     or remove its package with pnpm remove.',
      '  2. Deploy the change.',
      '  3. Run this purge again. After a pnpm remove, pass --schema-name=<name>.',
      'Pass --force to skip this check.',
    ].join('\n');
  }
  return undefined;
}

/** @param {string | undefined} rootDir @param {string} pluginId @returns {string | undefined} */
export function rootPluginPackage(rootDir, pluginId) {
  if (rootDir === undefined) return undefined;
  const pkg = readJson(join(rootDir, 'package.json'));
  const names = Object.keys({ ...pkg?.dependencies, ...pkg?.optionalDependencies });
  return names.find((name) => readJson(join(rootDir, 'node_modules', name, 'package.json'))?.hydraos?.id === pluginId);
}

/** @param {{ id: string, packageName: string | undefined, rootDir: string | undefined }} info @returns {string[]} */
export function followupSteps(info) {
  const pkg = info.packageName ?? `@hydrahost/plugin-${info.id}`;
  const head = [
    '',
    'Followup steps (not automated — do these by hand):',
    "  1. Remove the plugin's entry from the operator file (hydraos.config.*), if it has one",
  ];
  if (info.rootDir !== undefined) {
    return [
      ...head,
      `  2. pnpm --dir ${shellArg(info.rootDir)} remove ${pkg}`,
      '  3. Rebuild + restart:',
      '       pnpm --filter @hydrahost/plugins-config build',
      '       pnpm --filter web build',
      `       or rebuild the image with --build-context operator-plugins=${shellArg(info.rootDir)}`,
      '',
    ];
  }
  return [
    ...head,
    `  2. pnpm --filter @hydrahost/plugins-config remove ${pkg}`,
    '  3. Rebuild + restart:',
    '       pnpm --filter @hydrahost/plugins-config build',
    '       pnpm --filter api build',
    '       pnpm --filter web build',
    '       pnpm dev:main',
    '',
  ];
}

/** @param {string} value */
function shellArg(value) {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** @param {string} file */
function readJson(file) {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // a package.json that does not parse names no plugin, the same as a missing one.
    return undefined;
  }
}
