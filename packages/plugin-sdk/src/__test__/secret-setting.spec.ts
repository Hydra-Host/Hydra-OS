import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';

import { envDefault } from '../env-default';
import { isSecretSetting, secretSetting, settingSchemaSteps } from '../secret-setting';

describe('isSecretSetting', () => {
  it.each<[string, z.ZodTypeAny, boolean]>([
    ['a plain string', z.string(), false],
    ['an object of plain fields', z.object({ a: z.string() }), false],
    ['an array of plain strings', z.array(z.string()), false],
    ['a marked string', secretSetting(z.string()), true],
    ['a marked string made optional', secretSetting(z.string()).optional(), true],
    ['a marked string made nullable', secretSetting(z.string()).nullable(), true],
    ['a marked string with an env default', secretSetting(z.string()).default(envDefault('X')), true],
    ['a marked string with a description', secretSetting(z.string()).describe('an api key'), true],
    ['a marked string with a minimum length', secretSetting(z.string()).min(1), true],
    ['a marked string with a transform', secretSetting(z.string()).transform((value) => value.trim()), true],
    ['a marked string in a pipeline', z.string().pipe(secretSetting(z.string())), true],
    ['a marked wrapper', secretSetting(z.string().optional()), true],
    ['an object with a marked field', z.object({ a: secretSetting(z.string()) }), true],
    ['an object with a marked field two levels down', z.object({ a: z.object({ b: secretSetting(z.string()) }) }), true],
    ['a refined object with a marked field', z.object({ a: secretSetting(z.string()) }).refine(() => true), true],
    ['an array of marked strings', z.array(secretSetting(z.string())), true],
    ['a record of marked strings', z.record(secretSetting(z.string())), true],
    ['a union of plain strings', z.union([z.string(), z.literal('auto')]), false],
    ['a union with a marked option', z.union([z.number(), secretSetting(z.string())]), true],
    [
      'a discriminated union of plain objects',
      z.discriminatedUnion('kind', [z.object({ kind: z.literal('a') }), z.object({ kind: z.literal('b') })]),
      false,
    ],
    [
      'a discriminated union with a marked field',
      z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('a') }),
        z.object({ kind: z.literal('b'), token: secretSetting(z.string()) }),
      ]),
      true,
    ],
    ['a tuple of plain values', z.tuple([z.string(), z.number()]), false],
    ['a tuple with a marked item', z.tuple([z.string(), secretSetting(z.string())]), true],
    ['a tuple with a marked rest', z.tuple([z.string()]).rest(secretSetting(z.string())), true],
    ['a plain string with a catch', z.string().catch(''), false],
    ['a marked string with a catch', secretSetting(z.string()).catch(''), true],
    ['a map of plain values', z.map(z.string(), z.number()), false],
    ['a map with marked values', z.map(z.string(), secretSetting(z.string())), true],
    ['a set of plain strings', z.set(z.string()), false],
    ['a set of marked strings', z.set(secretSetting(z.string())), true],
    ['an intersection of plain objects', z.intersection(z.object({ a: z.string() }), z.object({ b: z.date() })), false],
    [
      'an intersection with a marked field',
      z.intersection(z.object({ a: z.string() }), z.object({ b: secretSetting(z.string()) })),
      true,
    ],
    ['a readonly plain string', z.string().readonly(), false],
    ['a readonly marked string', secretSetting(z.string()).readonly(), true],
    ['a branded plain string', z.string().brand('id'), false],
    ['a branded marked string', secretSetting(z.string()).brand('id'), true],
    ['an object with a marked catchall', z.object({ a: z.string() }).catchall(secretSetting(z.string())), true],
    ['a plain native enum', z.nativeEnum({ A: 'a', B: 'b' }), false],
    ['a lazy schema, which the reader cannot look into', z.lazy(() => z.string()), true],
    ['an unknown value', z.unknown(), true],
    ['a record of unknown values', z.record(z.unknown()), true],
    ['a function', z.function(), true],
  ])('%s', (_name, schema, expected) => {
    expect(isSecretSetting(schema)).toBe(expected);
  });

  it('keeps the static type and the parse result of the schema', () => {
    const schema = secretSetting(z.number());
    expectTypeOf(schema.parse(1)).toEqualTypeOf<number>();
    expect(schema.parse(1)).toBe(1);
  });
});

describe('settingSchemaSteps', () => {
  it('gives each inner schema with its place', () => {
    const host = z.string();
    const rest = z.number();
    const key = z.string();
    const value = z.boolean();

    expect(settingSchemaSteps(z.object({ host }).catchall(rest))).toEqual([
      { kind: 'key', key: 'host', schema: host },
      { kind: 'value', schema: rest },
    ]);
    expect(settingSchemaSteps(z.record(key, value))).toEqual([
      { kind: 'entryKey', schema: key },
      { kind: 'value', schema: value },
    ]);
    expect(settingSchemaSteps(z.array(host).optional())?.map((step) => step.kind)).toEqual(['same']);
    expect(settingSchemaSteps(z.tuple([host]).rest(rest))?.map((step) => step.kind)).toEqual(['item', 'item']);
  });

  it('gives no step for a leaf and undefined for a type that it cannot look into', () => {
    expect(settingSchemaSteps(z.string())).toEqual([]);
    expect(settingSchemaSteps(z.lazy(() => z.string()))).toBeUndefined();
  });
});
