// settingValueProblem names why a layer cannot hold a value for a setting, and never the value.
import { envDefault, secretSetting } from '@hydrahost/plugin-sdk';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

import { settingCredentialsProblem, settingGuardsSecret, settingValueProblem } from './setting-value-problem.js';

const { z }: typeof import('zod') = createRequire(import.meta.url)('zod');

enum Level {
  Low = 'low',
  High = 'high',
}

enum Tier {
  Bronze,
  Gold = 'gold',
}

const SECRET_PROBLEM = 'is treated as a secret, and the plugin manager does not store a secret';
const CREDENTIALS_PROBLEM =
  'holds a URL with a user, a password or a credential in the query, and the plugin manager does not store one. Put the secret in the environment variable of a secret setting';
const UNCHECKED_PROBLEM = 'cannot be checked against the settings schema of the plugin';
const REFUSED_PROBLEM = 'has a value that the settings schema of the plugin refuses';

const schema = z.object({
  name: z.string(),
  port: z.number().int().default(8080),
  debug: z.boolean().optional(),
  mode: z.enum(['plan', 'apply']).default('plan'),
  level: z.nativeEnum(Level),
  tier: z.nativeEnum(Tier).optional(),
  evenMode: z
    .enum(['plan', 'apply'])
    .refine((mode) => mode !== 'apply')
    .optional(),
  slug: z
    .string()
    .regex(/^[a-z]+$/)
    .optional(),
  opaque: z.unknown(),
  extras: z.record(z.unknown()).optional(),
  tree: z.lazy(() => z.string()).optional(),
  hosts: z.array(z.string()),
  email: z.string().email(),
  endpoint: z.string().url().default(envDefault('FIX_ENDPOINT', 'https://api.example.test')),
  apiKey: secretSetting(z.string().default(envDefault('FIX_KEY'))),
  nested: z.object({ token: secretSetting(z.string()) }).optional(),
});

const urlSchema = z.object({
  name: z.string(),
  port: z.number(),
  debug: z.boolean().optional(),
  plainText: z.string().default('https://example.test'),
  endpoint: z.string().url().default(envDefault('FIX_ENDPOINT', 'https://api.example.test')),
  urls: z.array(z.string().url()).optional(),
  wrapped: z.string().url().nullable().optional().readonly(),
  mapped: z.record(z.string().url()).optional(),
  apiKey: secretSetting(z.string().url()),
});

describe('settingValueProblem', () => {
  it.each([
    ['name', 'hub'],
    ['port', 9090],
    ['debug', true],
    ['mode', 'apply'],
    ['level', 'high'],
    ['hosts', ['a', 'b']],
    ['endpoint', 'https://eu.example.test'],
  ])('accepts a value of %s that its schema accepts', (key, value) => {
    expect(settingValueProblem({ schema, key, value })).toBeUndefined();
  });

  it('accepts any value of a key that the schema does not hold', () => {
    expect(settingValueProblem({ schema, key: 'stale', value: { any: 1 } })).toBeUndefined();
  });

  it('refuses a credential in a value of a key that the schema does not hold', () => {
    expect(settingValueProblem({ schema, key: 'stale', value: 'https://ops:hunter2@example.test' })).toBe(
      CREDENTIALS_PROBLEM,
    );
  });

  it.each([
    ['a default', z.object({ name: z.string() }).default({ name: 'hub' })],
    ['an optional', z.object({ name: z.string() }).optional()],
    ['a pipeline', z.object({ name: z.string() }).pipe(z.object({ name: z.string() }))],
    ['an intersection', z.intersection(z.object({ name: z.string() }), z.object({ port: z.number() }))],
    ['a union', z.union([z.object({ name: z.string() }), z.object({ port: z.number() })])],
    ['a type that is not an object', z.string()],
  ])('refuses each value when the root of the schema is %s', (_name, wrapped) => {
    expect(settingValueProblem({ schema: wrapped, key: 'name', value: 'hub' })).toBe(UNCHECKED_PROBLEM);
    expect(settingValueProblem({ schema: wrapped, key: 'stale', value: 1 })).toBe(UNCHECKED_PROBLEM);
  });

  it('does not read an inherited key as a setting', () => {
    expect(settingValueProblem({ schema, key: 'toString', value: 1 })).toBeUndefined();
  });

  it('reads the settings of a refined schema', () => {
    const refined = schema.refine(() => true);

    expect(settingValueProblem({ schema: refined, key: 'name', value: 1 })).toBe('needs a string value');
  });

  it.each([
    ['name', 5, 'needs a string value'],
    ['port', '9090', 'needs a number value'],
    ['debug', 'yes', 'needs a boolean value'],
    ['name', undefined, 'needs a string value'],
  ])('names the type that %s needs when the value has another type', (key, value, problem) => {
    expect(settingValueProblem({ schema, key, value })).toBe(problem);
  });

  it.each([
    ['email', 'hunter2'],
    ['endpoint', 'not a url'],
    ['slug', 'Not-A-Slug'],
    ['port', 1.5],
    ['evenMode', 'apply'],
  ])('says that the schema refuses a value of %s that has the right type', (key, value) => {
    expect(settingValueProblem({ schema, key, value })).toBe(REFUSED_PROBLEM);
  });

  it.each([
    ['hosts', 'a,b'],
    ['hosts', [1, 2]],
    ['tier', 'silver'],
    ['tier', { any: 1 }],
  ])('says only that the schema refuses a value of the json setting %s', (key, value) => {
    expect(settingValueProblem({ schema, key, value })).toBe(REFUSED_PROBLEM);
  });

  it('accepts a member of a native enum with a numeric member, which is a json setting', () => {
    expect(settingValueProblem({ schema, key: 'tier', value: 'gold' })).toBeUndefined();
  });

  it('says only that the schema refuses each value of an enum with no option', () => {
    const options: [string, ...string[]] = ['only'];
    options.pop();
    const empty = z.object({ mode: z.enum(options) });

    expect(settingValueProblem({ schema: empty, key: 'mode', value: 'only' })).toBe(REFUSED_PROBLEM);
  });

  it('lists the options of an enum setting that refuses the value', () => {
    expect(settingValueProblem({ schema, key: 'mode', value: 'destroy' })).toBe(
      'needs an enum value, one of: plan, apply',
    );
  });

  it('lists the string values of a native enum setting that refuses the value', () => {
    expect(settingValueProblem({ schema, key: 'level', value: 'mid' })).toBe('needs an enum value, one of: low, high');
  });

  it.each([
    ['apiKey', 's3cret'],
    ['apiKey', 5],
    ['nested', { token: 's3cret' }],
  ])('refuses each value of the secret setting %s', (key, value) => {
    expect(settingValueProblem({ schema, key, value })).toBe(SECRET_PROBLEM);
  });

  it.each([
    ['opaque', 'plain'],
    ['extras', { note: 'plain' }],
    ['tree', 'plain'],
  ])('refuses each value of %s, whose type the hub cannot look into, as a secret', (key, value) => {
    expect(settingValueProblem({ schema, key, value })).toBe(SECRET_PROBLEM);
  });

  it('never holds the value in the text', () => {
    const problem = settingValueProblem({ schema, key: 'endpoint', value: 'ftp//ops:hunter2@host' });

    expect(problem).toBe(REFUSED_PROBLEM);
    expect(problem).not.toContain('hunter2');
  });

  it.each([
    ['endpoint', 'https://ops:hunter2@example.test'],
    ['endpoint', 'https://ops@example.test'],
    ['endpoint', 'https://example.test/path?token=hunter2'],
    ['endpoint', 'https://example.test/path?a=1&api_key=hunter2'],
    ['endpoint', 'https://example.test/path?X-Amz-Signature=hunter2'],
    ['name', 'https://ops:hunter2@example.test'],
    ['hosts', ['https://example.test', 'https://ops:hunter2@example.test']],
  ])('refuses a value of %s that carries a credential in a URL, without the value', (key, value) => {
    const problem = settingValueProblem({ schema, key, value });

    expect(problem).toBe(CREDENTIALS_PROBLEM);
    expect(problem).not.toContain('hunter2');
  });

  it.each([
    ['endpoint', 'https://example.test:8443/path?region=eu&page=2'],
    ['name', 'ops:hunter2@not-a-url'],
    ['name', 'plain text with ? and @'],
  ])('accepts a value of %s that has no credential in a URL', (key, value) => {
    expect(settingValueProblem({ schema, key, value })).toBeUndefined();
  });

  it('refuses a secret setting as a secret before it looks for a credential', () => {
    expect(settingValueProblem({ schema, key: 'apiKey', value: 'https://ops:hunter2@example.test' })).toBe(
      SECRET_PROBLEM,
    );
  });

  it('refuses a value whose check throws, without the error text', () => {
    const throwing = z.object({
      name: z.string().refine(() => {
        throw new Error('hunter2');
      }),
    });

    expect(settingValueProblem({ schema: throwing, key: 'name', value: 'a' })).toBe(REFUSED_PROBLEM);
  });
});

describe('settingCredentialsProblem', () => {
  it.each([
    'https://ops:hunter2@example.test',
    'https://example.test?token=hunter2',
    { nested: ['https://ops@example.test'] },
  ])('names the problem of a value with a credential in a URL', (value) => {
    expect(settingCredentialsProblem(value)).toBe(CREDENTIALS_PROBLEM);
  });

  it.each(['https://example.test?region=eu', 'plain', 5, null, undefined])(
    'finds no problem in a value with no credential',
    (value) => {
      expect(settingCredentialsProblem(value)).toBeUndefined();
    },
  );
});

describe('settingGuardsSecret', () => {
  it.each(['endpoint', 'urls', 'wrapped', 'mapped'])(
    'is true for the URL setting %s of a schema with a secret',
    (key) => {
      expect(settingGuardsSecret({ schema: urlSchema, key })).toBe(true);
    },
  );

  it.each([
    ['plain string', 'name'],
    ['plain string with a default', 'plainText'],
    ['number', 'port'],
    ['boolean', 'debug'],
  ])('is true for a %s setting of a schema with a secret', (_kind, key) => {
    expect(settingGuardsSecret({ schema: urlSchema, key })).toBe(true);
  });

  it('is false for the secret setting itself', () => {
    expect(settingGuardsSecret({ schema: urlSchema, key: 'apiKey' })).toBe(false);
  });

  it.each(['stale', 'toString'])('is false for %s, which the schema does not have', (key) => {
    expect(settingGuardsSecret({ schema: urlSchema, key })).toBe(false);
  });

  it.each(['endpoint', 'name', 'port', 'debug'])(
    'is false for the setting %s of a schema with no secret setting',
    (key) => {
      const open = z.object({ endpoint: z.string().url(), name: z.string(), port: z.number(), debug: z.boolean() });

      expect(settingGuardsSecret({ schema: open, key })).toBe(false);
    },
  );

  it('is false when the root of the schema is not an object', () => {
    expect(settingGuardsSecret({ schema: z.string().url(), key: 'endpoint' })).toBe(false);
  });
});
