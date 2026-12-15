import type { DynamicModule, InjectionToken, Type } from '@nestjs/common';
import {
  GLOBAL_MODULE_METADATA,
  MODULE_METADATA,
  PARAMTYPES_METADATA,
  PROPERTY_DEPS_METADATA,
  SELF_DECLARED_DEPS_METADATA,
} from '@nestjs/common/constants';
import { isRecord } from '@repo/utils';

export function isModuleClass(entry: unknown): entry is Type<unknown> {
  return typeof entry === 'function';
}

function isInjectionToken(value: unknown): value is InjectionToken {
  return typeof value === 'string' || typeof value === 'symbol' || typeof value === 'function';
}

export function metadataList(key: string, target: object): unknown[] {
  const value: unknown = Reflect.getMetadata(key, target);
  return Array.isArray(value) ? value : [];
}

function staticImportsOf(moduleClass: Type<unknown>): unknown[] {
  return metadataList(MODULE_METADATA.IMPORTS, moduleClass);
}

function providerToken(provider: unknown): InjectionToken | undefined {
  if (isModuleClass(provider)) return provider;
  if (isRecord(provider) && isInjectionToken(provider.provide)) return provider.provide;
  return undefined;
}

function scopedTokens(scoped: readonly DynamicModule[]): Set<InjectionToken> {
  const tokens = new Set<InjectionToken>();
  for (const mod of scoped) {
    for (const provider of mod.providers ?? []) {
      const token = providerToken(provider);
      if (token !== undefined) tokens.add(token);
    }
    for (const exported of mod.exports ?? []) {
      if (isInjectionToken(exported)) tokens.add(exported);
    }
  }
  return tokens;
}

// as Nest resolves them: an explicit @Inject replaces the design type at its index, so that type is not a dependency
function constructorDependencies(target: Type<unknown>): unknown[] {
  const params = [...metadataList(PARAMTYPES_METADATA, target)];
  for (const dep of metadataList(SELF_DECLARED_DEPS_METADATA, target)) {
    if (isRecord(dep) && typeof dep.index === 'number') params[dep.index] = dep.param;
  }
  return params;
}

function classDependencies(target: Type<unknown>): unknown[] {
  const properties = metadataList(PROPERTY_DEPS_METADATA, target).map((dep) => (isRecord(dep) ? dep.type : undefined));
  return [...constructorDependencies(target), ...properties];
}

export function providerDependencies(provider: unknown): unknown[] {
  if (isModuleClass(provider)) return classDependencies(provider);
  if (!isRecord(provider)) return [];
  if (isModuleClass(provider.useClass)) return classDependencies(provider.useClass);
  if ('useExisting' in provider) return [provider.useExisting];
  if (Array.isArray(provider.inject)) return provider.inject.map((dep) => (isRecord(dep) ? dep.token : dep));
  return [];
}

function injectsScopedToken(moduleClass: Type<unknown>, tokens: ReadonlySet<InjectionToken>): boolean {
  const injectables = [
    ...metadataList(MODULE_METADATA.PROVIDERS, moduleClass),
    ...metadataList(MODULE_METADATA.CONTROLLERS, moduleClass),
  ];
  return injectables.some((injectable) =>
    providerDependencies(injectable).some((dep) => isInjectionToken(dep) && tokens.has(dep)),
  );
}

// metadata, not module state: the mark lives as long as the IMPORTS entry it marks, across re-evaluations of this file
const APPENDED_SCOPED_MODULE = 'plugin-host:appended-scoped-module';

/** true for a host module that shareScopedModules appended to a nested plugin module, on this run or an earlier one */
export function isAppendedScopedModule(entry: unknown): boolean {
  return typeof entry === 'object' && entry !== null && Reflect.getOwnMetadata(APPENDED_SCOPED_MODULE, entry) === true;
}

// module metadata is process-wide, so only a nested module whose own injectables ask for a scoped token gets
// the scoped modules appended; a shared third-party module such as HttpModule stays byte-for-byte as it was.
export function shareScopedModules(root: Type<unknown>, scoped: readonly DynamicModule[]): void {
  const tokens = scopedTokens(scoped);
  const visited = new Set<Type<unknown>>([root]);
  const pending = staticImportsOf(root).filter(isModuleClass);
  while (pending.length > 0) {
    const nested = pending.pop();
    if (nested === undefined || visited.has(nested)) continue;
    visited.add(nested);
    const existing = staticImportsOf(nested);
    pending.push(...existing.filter(isModuleClass));
    if (Reflect.getMetadata(GLOBAL_MODULE_METADATA, nested) === true) continue;
    if (!injectsScopedToken(nested, tokens)) continue;
    const missing = scoped.filter((mod) => !existing.includes(mod));
    if (missing.length > 0) {
      for (const mod of missing) Reflect.defineMetadata(APPENDED_SCOPED_MODULE, true, mod);
      Reflect.defineMetadata(MODULE_METADATA.IMPORTS, [...existing, ...missing], nested);
    }
  }
}
