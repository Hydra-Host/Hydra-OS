import { collectEnvNames, collectEnvSources, isSecretSetting, settingSchemaSteps } from '@hydrahost/plugin-sdk';
import { createRequire } from 'node:module';
import type { z } from 'zod';

import { ignoredSettingKeys, rootObject, settingSources } from './assemble.js';
import type { DiscoveredPackage } from './discover.js';
import type { HydraosConfigEntry } from './hydraos-config.js';

// plugins require zod, and its esm build defines other classes, so instanceof needs the cjs build.
const {
  ZodBoolean,
  ZodBranded,
  ZodCatch,
  ZodDefault,
  ZodEffects,
  ZodEnum,
  ZodNativeEnum,
  ZodNullable,
  ZodNumber,
  ZodOptional,
  ZodPipeline,
  ZodReadonly,
  ZodString,
}: typeof import('zod') = createRequire(import.meta.url)('zod');

export type PluginSettingsFieldKind = 'string' | 'number' | 'boolean' | 'enum' | 'json';

export interface PluginSettingsField {
  key: string;
  kind: PluginSettingsFieldKind;
  // the allowed values, for the enum kind only
  options?: string[];
  description?: string;
  secret: boolean;
  // whether the settings schema refuses a missing value, so a config layer or a variable must supply one
  required: boolean;
  // the value that applies when no config layer and no environment variable sets the setting;
  // absent for a secret field, always
  default?: unknown;
  // names of the variables that can supply the setting
  envNames?: string[];
  set: boolean;
  source?: string;
  // absent for a secret field, always
  value?: unknown;
  // true when the value held a URL with a user, a password or a credential in the query, which the hub removed
  credentialsRemoved?: boolean;
  // true for a plain setting of a plugin that has a secret setting: an edit of it needs plugin-grants:write
  needsGrantsWrite: boolean;
}

// the wire schema is PluginSettingsDocumentSchema in @repo/api-client, a devDependency that the source
// cannot import; the spec parses a built document against it
export interface PluginSettingsDocument {
  pluginId: string;
  enabled: boolean;
  hasSchema: boolean;
  fields: PluginSettingsField[];
  ignoredSettings: string[];
}

export function buildSettingsDocument(
  pkg: DiscoveredPackage,
  entry: HydraosConfigEntry | undefined,
  env: Readonly<Record<string, string | undefined>>,
  enabled: boolean,
): PluginSettingsDocument {
  const schema = pkg.manifest?.configSchema;
  const shape = schema === undefined ? undefined : rootObject(schema)?.shape;
  const sources = settingSources(pkg, entry, env);
  const layered = entry?.settings ?? {};
  const fieldShape: Record<string, z.ZodTypeAny> = shape ?? {};
  const values = schema === undefined ? undefined : parsedSettings(schema, layered);
  return {
    pluginId: pkg.meta.id,
    enabled,
    hasSchema: schema !== undefined,
    fields: Object.entries(fieldShape).map(([key, field]) =>
      settingsField(key, field, sources[key], values, layered, env, guardsSecret(fieldShape, key)),
    ),
    ignoredSettings: entry === undefined ? [] : ignoredSettingKeys(pkg, entry),
  };
}

function settingsField(
  key: string,
  field: z.ZodTypeAny,
  source: string | undefined,
  values: Record<string, unknown> | undefined,
  layered: Record<string, unknown>,
  env: Readonly<Record<string, string | undefined>>,
  needsGrantsWrite: boolean,
): PluginSettingsField {
  const secret = isSecretSetting(field);
  const value = values !== undefined && Object.hasOwn(values, key) ? values[key] : undefined;
  // settings that do not parse have no value to show, but a layer or the environment still supplied some of them
  const set = values === undefined ? isSupplied(key, source, layered) : isSetValue(value);
  // the only place where a setting value leaves the hub, and a secret one never does
  const shown = secret || !isSetValue(value) ? undefined : withoutUrlCredentials(jsonSafe(value));
  const options = enumOptions(field);
  const unset = withoutLayer(field);
  const defaults = envDefaultNodes(field);
  const envNames = [...new Set(defaults.flatMap((node) => collectEnvNames(node)))];
  // with a variable set, the default of the schema evaluates to the value of the variable, which can be a secret
  const fallback = isEnvSupplied(defaults, env) ? undefined : shownDefault(secret, unset.value);
  return {
    key,
    kind: kindOf(field),
    ...(options === undefined ? {} : { options }),
    ...(field.description === undefined ? {} : { description: field.description }),
    secret,
    needsGrantsWrite,
    required: unset.required,
    ...(fallback === undefined ? {} : { default: fallback }),
    ...(envNames.length === 0 ? {} : { envNames }),
    set,
    ...(source === undefined ? {} : { source }),
    ...(shown === undefined ? {} : { value: shown.value }),
    ...(shown?.removed === true ? { credentialsRemoved: true } : {}),
  };
}

function isSetValue(value: unknown): boolean {
  return value !== undefined && value !== '';
}

function isEnvSupplied(defaults: readonly z.ZodTypeAny[], env: Readonly<Record<string, string | undefined>>): boolean {
  // an env default reads the process environment, whatever environment the caller passed
  return defaults.some((node) => [env, process.env].some((given) => collectEnvSources(node, given).length > 0));
}

// the env walk of the sdk stops at wrappers that the settings walk looks into
function envDefaultNodes(field: z.ZodTypeAny): z.ZodTypeAny[] {
  const found: z.ZodTypeAny[] = [];
  const visit = (node: z.ZodTypeAny): void => {
    if (node instanceof ZodDefault) found.push(node);
    (settingSchemaSteps(node) ?? []).forEach((step) => visit(step.schema));
  };
  visit(field);
  return found;
}

function isSupplied(key: string, source: string | undefined, layered: Record<string, unknown>): boolean {
  // a key that no layer holds has a source only when a variable of the environment supplies it
  return Object.hasOwn(layered, key) ? isSetValue(layered[key]) : source !== undefined;
}

// undefined when the settings do not parse or a schema default throws, so no field has a value to show
function parsedSettings(schema: z.ZodTypeAny, settings: Record<string, unknown>): Record<string, unknown> | undefined {
  try {
    const parsed = schema.safeParse(settings);
    if (!parsed.success) return undefined;
    const data: unknown = parsed.data;
    return typeof data === 'object' && data !== null ? Object.fromEntries(Object.entries(data)) : undefined;
  } catch {
    return undefined;
  }
}

function unwrapped(field: z.ZodTypeAny): z.ZodTypeAny {
  let node = field;
  for (;;) {
    if (node instanceof ZodOptional || node instanceof ZodNullable) node = node.unwrap();
    else if (node instanceof ZodBranded || node instanceof ZodReadonly) node = node.unwrap();
    else if (node instanceof ZodDefault) node = node.removeDefault();
    else if (node instanceof ZodCatch) node = node.removeCatch();
    else if (node instanceof ZodPipeline) node = node._def.out;
    // a transform can return any type, so only its json form is known
    else if (node instanceof ZodEffects && node._def.effect.type !== 'transform') node = node.innerType();
    else return node;
  }
}

export function kindOf(field: z.ZodTypeAny): PluginSettingsFieldKind {
  const node = unwrapped(field);
  if (node instanceof ZodString) return 'string';
  if (node instanceof ZodNumber) return 'number';
  if (node instanceof ZodBoolean) return 'boolean';
  return selectOptions(node) === undefined ? 'json' : 'enum';
}

// any plain setting of a plugin that holds a secret can name the host that receives the secret
export function guardsSecret(shape: Readonly<Record<string, z.ZodTypeAny>>, key: string): boolean {
  if (!Object.hasOwn(shape, key) || isSecretSetting(shape[key])) return false;
  return Object.values(shape).some((field) => isSecretSetting(field));
}

export function enumOptions(field: z.ZodTypeAny): string[] | undefined {
  return selectOptions(unwrapped(field));
}

// a form selects a string, so an enum with a numeric member, or with no member, is shown as json
function selectOptions(node: z.ZodTypeAny): string[] | undefined {
  const values = enumValues(node);
  if (values === undefined) return undefined;
  const options = values.flatMap((value) => (typeof value === 'string' ? [value] : []));
  return options.length === 0 || options.length < values.length ? undefined : options;
}

function enumValues(node: z.ZodTypeAny): readonly unknown[] | undefined {
  if (node instanceof ZodEnum) {
    const options: readonly unknown[] = node.options;
    return options;
  }
  if (!(node instanceof ZodNativeEnum)) return undefined;
  const members: Record<string, string | number> = node.enum;
  return Object.values(members);
}

interface UnsetOutcome {
  required: boolean;
  value?: unknown;
}

// a default that throws supplies no value, so the setting needs one
function withoutLayer(field: z.ZodTypeAny): UnsetOutcome {
  try {
    const parsed = field.safeParse(undefined);
    return parsed.success ? { required: false, value: parsed.data } : { required: true };
  } catch {
    return { required: true };
  }
}

function shownDefault(secret: boolean, value: unknown): unknown {
  if (secret || !isSetValue(value)) return undefined;
  const shown = withoutUrlCredentials(jsonSafe(value));
  return shown.removed ? undefined : shown.value;
}

function jsonSafe(value: unknown): unknown {
  try {
    const copy: unknown = JSON.parse(JSON.stringify(value));
    return copy;
  } catch {
    return undefined;
  }
}

const CREDENTIAL_QUERY_KEY =
  /^(key|sig|auth|authorization)$|token|secret|passw|pwd|api[-_]?key|access[-_]?key|credential|signature/i;

export interface ShownValue {
  value: unknown;
  removed: boolean;
}

// a plain setting such as a database URL can hold a user, a password or a token; takes the JSON-safe copy of a value
export function withoutUrlCredentials(value: unknown): ShownValue {
  if (typeof value === 'string') return withoutCredentials(value);
  if (Array.isArray(value)) {
    const items = value.map((item: unknown) => withoutUrlCredentials(item));
    return { value: items.map((item) => item.value), removed: items.some((item) => item.removed) };
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).map(([key, item]: [string, unknown]) => ({
      key,
      shown: withoutUrlCredentials(item),
    }));
    return {
      value: Object.fromEntries(entries.map(({ key, shown }) => [key, shown.value])),
      removed: entries.some(({ shown }) => shown.removed),
    };
  }
  return { value, removed: false };
}

function withoutCredentials(text: string): ShownValue {
  if (!URL.canParse(text)) return { value: text, removed: false };
  const url = new URL(text);
  const queryKeys = [...new Set(url.searchParams.keys())].filter((name) => CREDENTIAL_QUERY_KEY.test(name));
  if (url.username === '' && url.password === '' && queryKeys.length === 0) return { value: text, removed: false };
  url.username = '';
  url.password = '';
  for (const name of queryKeys) url.searchParams.delete(name);
  return { value: url.href, removed: true };
}
