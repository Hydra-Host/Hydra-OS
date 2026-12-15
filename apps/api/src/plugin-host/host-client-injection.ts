import type { InjectionToken, Type } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { isRecord } from '@repo/utils';

import { isAppendedScopedModule, isModuleClass, metadataList, providerDependencies } from './scoped-module-imports';

interface ModuleParts {
  moduleClass: Type<unknown>;
  imports: unknown[];
  injectables: unknown[];
  /** what a DynamicModule entry adds to the metadata that its module class declares */
  addedImports: unknown[];
  addedInjectables: unknown[];
}

export interface PluginUnderCheck {
  pluginId: string;
  moduleClass: Type<unknown>;
  /** the db:full capability, which makes the host client a legitimate dependency */
  dataAccess: boolean;
}

export interface HostClientBoundary {
  modules: ReadonlySet<Type<unknown>>;
  client: InjectionToken;
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isForwardReference(value: unknown): value is { forwardRef: () => unknown } {
  return isRecord(value) && typeof value.forwardRef === 'function';
}

function withoutForwardReference(value: unknown): unknown {
  return isForwardReference(value) ? value.forwardRef() : value;
}

function moduleParts(entry: unknown): ModuleParts | undefined {
  const moduleClass = isRecord(entry) ? entry.module : entry;
  if (!isModuleClass(moduleClass)) return undefined;
  const addedImports = isRecord(entry) ? listOf(entry.imports) : [];
  const addedInjectables = isRecord(entry) ? [...listOf(entry.providers), ...listOf(entry.controllers)] : [];
  return {
    moduleClass,
    imports: [...metadataList(MODULE_METADATA.IMPORTS, moduleClass), ...addedImports],
    injectables: [
      ...metadataList(MODULE_METADATA.PROVIDERS, moduleClass),
      ...metadataList(MODULE_METADATA.CONTROLLERS, moduleClass),
      ...addedInjectables,
    ],
    addedImports,
    addedInjectables,
  };
}

/** Visits each module reachable through `imports` once; `visit` returns the imports of that module to follow.
 * Not the walk of shareScopedModules, which rewrites class metadata and so follows class entries only. */
async function walkModules(root: unknown, visit: (parts: ModuleParts, entry: unknown) => unknown[]): Promise<void> {
  const visited = new Set<unknown>();
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    // an imports entry is a class, a DynamicModule, a promise of one, or a forwardRef to a class
    const entry = withoutForwardReference(await pending.pop());
    if (visited.has(entry)) continue;
    visited.add(entry);
    const parts = moduleParts(entry);
    if (parts !== undefined) pending.push(...visit(parts, entry));
  }
}

export async function hostModuleClasses(root: Type<unknown>): Promise<ReadonlySet<Type<unknown>>> {
  const classes = new Set<Type<unknown>>();
  await walkModules(root, (parts) => {
    classes.add(parts.moduleClass);
    return parts.imports;
  });
  return classes;
}

function injectableName(injectable: unknown): string {
  const token: unknown = isRecord(injectable) ? injectable.provide : injectable;
  if (typeof token === 'function') return token.name;
  return typeof token === 'string' || typeof token === 'symbol' ? String(token) : 'an unnamed provider';
}

/** The denial proxy covers PLUGIN_PRISMA_CLIENT only: the global PrismaModule resolves the class token for every
 * module. A host module class keeps what it declares; what a DynamicModule entry adds to it comes from the plugin. */
export async function assertNoHostClientInjection(plugin: PluginUnderCheck, host: HostClientBoundary): Promise<void> {
  if (plugin.dataAccess) return;
  const offenders = new Set<string>();
  await walkModules(plugin.moduleClass, (parts, entry) => {
    if (isAppendedScopedModule(entry)) return [];
    const hostClass = host.modules.has(parts.moduleClass);
    for (const injectable of hostClass ? parts.addedInjectables : parts.injectables) {
      if (providerDependencies(injectable).map(withoutForwardReference).includes(host.client)) {
        offenders.add(`${injectableName(injectable)} (${parts.moduleClass.name})`);
      }
    }
    return hostClass ? parts.addedImports : parts.imports;
  });
  if (offenders.size === 0) return;
  throw new Error(
    `Plugin "${plugin.pluginId}" injects the host PrismaClient in ${[...offenders].join(', ')} without dataAccess: 'full' in its manifest and the db:full grant. Inject PLUGIN_SCHEMA_DB for the tables of the plugin.`,
  );
}
