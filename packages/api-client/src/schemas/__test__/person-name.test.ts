import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { personNameInputSchema, personNameViolationMessage, rejectDisallowedPersonName } from '../person-name';

const field = z.string().superRefine(rejectDisallowedPersonName('Name'));

const messages = (schema: z.ZodType, value: string) => {
  const result = schema.safeParse(value);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
};

const NOT_ALLOWED = 'Name contains characters that are not allowed: ';

describe('person name rule', () => {
  it.each([
    ["O'Brien"],
    ['Jean-Luc'],
    ['María José'],
    ['Zoë'],
    ['山田 太郎'],
    ['محمد علي'],
    ['Zoe\u0308'],
    ['Dr. "Bob" Smith'],
  ])('accepts %s', (name) => {
    expect(messages(field, name)).toEqual([]);
  });

  it.each([
    ['line feed', 'Ada\nLovelace', 'U+000A'],
    ['carriage return', 'Ada\rLovelace', 'U+000D'],
    ['tab', 'Ada\tLovelace', 'U+0009'],
    ['null', 'Ada\u0000Lovelace', 'U+0000'],
    ['next line control', 'Ada\u0085Lovelace', 'U+0085'],
    ['line separator', 'Ada\u2028Lovelace', 'U+2028'],
    ['paragraph separator', 'Ada\u2029Lovelace', 'U+2029'],
    ['arabic letter mark', 'Ada\u061CLovelace', 'U+061C'],
    ['left-to-right mark', 'Ada\u200ELovelace', 'U+200E'],
    ['right-to-left mark', 'Ada\u200FLovelace', 'U+200F'],
    ['left-to-right embedding', 'Ada\u202ALovelace', 'U+202A'],
    ['right-to-left embedding', 'Ada\u202BLovelace', 'U+202B'],
    ['pop directional formatting', 'Ada\u202CLovelace', 'U+202C'],
    ['left-to-right override', 'Ada\u202DLovelace', 'U+202D'],
    ['right-to-left override', 'Ada\u202ELovelace', 'U+202E'],
    ['left-to-right isolate', 'Ada\u2066Lovelace', 'U+2066'],
    ['right-to-left isolate', 'Ada\u2067Lovelace', 'U+2067'],
    ['first strong isolate', 'Ada\u2068Lovelace', 'U+2068'],
    ['pop directional isolate', 'Ada\u2069Lovelace', 'U+2069'],
    ['less-than sign', 'Ada<b>', '< >'],
  ])('rejects a %s', (_label, name, shown) => {
    expect(messages(field, name)).toEqual([`${NOT_ALLOWED}${shown}`]);
  });

  it('lists each offending character once, in order of appearance', () => {
    expect(messages(field, 'a\u202Eb\nc\u202E<')).toEqual([`${NOT_ALLOWED}U+202E U+000A <`]);
  });

  it('reports no message for an allowed name', () => {
    expect(personNameViolationMessage('Name', "O'Brien")).toBeNull();
  });
});

describe('personNameInputSchema', () => {
  it('trims and requires a value', () => {
    const schema = personNameInputSchema('First name');
    expect(schema.parse('  Ada ')).toBe('Ada');
    expect(messages(schema, '   ')).toEqual(['First name is required']);
  });

  it('rejects a refused character in a new value', () => {
    expect(messages(personNameInputSchema('First name'), 'Ada\u202E')).toEqual([
      'First name contains characters that are not allowed: U+202E',
    ]);
  });

  it('keeps an unchanged stored value and still rejects a changed one', () => {
    const schema = personNameInputSchema('First name', 'Ada\u202Eb');
    expect(schema.parse('Ada\u202Eb')).toBe('Ada\u202Eb');
    expect(messages(schema, 'Ada\u202Ec')).toEqual(['First name contains characters that are not allowed: U+202E']);
  });
});
