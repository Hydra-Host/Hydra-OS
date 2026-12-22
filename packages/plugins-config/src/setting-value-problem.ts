import { isSecretSetting } from '@hydrahost/plugin-sdk';
import type { z } from 'zod';

import { rootObject } from './assemble.js';
import {
  enumOptions,
  guardsSecret,
  kindOf,
  type PluginSettingsFieldKind,
  withoutUrlCredentials,
} from './settings-document.js';

// true for a marked setting and for a type that the hub cannot look into, which can hold one
const SECRET_PROBLEM = 'is treated as a secret, and the plugin manager does not store a secret';
const CREDENTIALS_PROBLEM =
  'holds a URL with a user, a password or a credential in the query, and the plugin manager does not store one. Put the secret in the environment variable of a secret setting';
const UNCHECKED_PROBLEM = 'cannot be checked against the settings schema of the plugin';
const REFUSED_PROBLEM = 'has a value that the settings schema of the plugin refuses';

const VALUE_TYPE: Partial<Record<PluginSettingsFieldKind, string>> = {
  string: 'string',
  number: 'number',
  boolean: 'boolean',
};

export function settingCredentialsProblem(value: unknown): string | undefined {
  return withoutUrlCredentials(value).removed ? CREDENTIALS_PROBLEM : undefined;
}

// the text names the kind and the enum options of the schema, never the value
export function settingValueProblem(input: { schema: z.ZodTypeAny; key: string; value: unknown }): string | undefined {
  const shape = rootObject(input.schema)?.shape;
  if (shape === undefined) return UNCHECKED_PROBLEM;
  if (!Object.hasOwn(shape, input.key)) return settingCredentialsProblem(input.value);
  const field: z.ZodTypeAny = shape[input.key];
  if (isSecretSetting(field)) return SECRET_PROBLEM;
  const credentials = settingCredentialsProblem(input.value);
  if (credentials !== undefined) return credentials;
  if (accepts(field, input.value)) return undefined;
  const kind = kindOf(field);
  if (kind === 'enum') {
    const options = enumOptions(field) ?? [];
    return options.some((option) => option === input.value)
      ? REFUSED_PROBLEM
      : `needs an enum value, one of: ${options.join(', ')}`;
  }
  const type = VALUE_TYPE[kind];
  return type === undefined || typeof input.value === type ? REFUSED_PROBLEM : `needs a ${type} value`;
}

// true for a plain setting of a plugin that has a secret setting, which can redirect where the secret goes
export function settingGuardsSecret(input: { schema: z.ZodTypeAny; key: string }): boolean {
  const shape = rootObject(input.schema)?.shape;
  return shape !== undefined && guardsSecret(shape, input.key);
}

function accepts(field: z.ZodTypeAny, value: unknown): boolean {
  try {
    return field.safeParse(value).success;
  } catch {
    return false;
  }
}
