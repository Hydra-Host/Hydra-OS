import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { multiLineText, singleLineText } from '../line-text';

const SINGLE_LINE_MESSAGE = 'must not contain control characters or line breaks';
const MULTI_LINE_MESSAGE = 'must not contain control characters other than tab and line breaks';

const messages = (schema: z.ZodType, value: string) => {
  const result = schema.safeParse(value);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
};

const DEFAULT_MAX_MESSAGE = messages(z.string().max(5), 'a'.repeat(6))[0];
const codePoint = (code: number) => `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
const cases = (codes: number[]) => codes.map((code) => [codePoint(code), code] as const);
const char = (code: number) => `a${String.fromCharCode(code)}b`;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

describe('singleLineText', () => {
  const schema = singleLineText(5);

  it('accepts text up to the limit and refuses one character more', () => {
    expect(messages(schema, 'a'.repeat(5))).toEqual([]);
    expect(messages(schema, 'a'.repeat(6))).toEqual([DEFAULT_MAX_MESSAGE]);
  });

  it.each(cases([...range(0x00, 0x1f), ...range(0x7f, 0x9f)]))('refuses %s with the control character message', (_label, code) => {
    expect(messages(schema, char(code))).toEqual([SINGLE_LINE_MESSAGE]);
  });

  it.each(cases([0x20, 0x7e, 0xa0]))('accepts %s', (_label, code) => {
    expect(messages(schema, char(code))).toEqual([]);
  });

  it('reports the length before the control character', () => {
    expect(messages(schema, `${'a'.repeat(6)}\n`)).toEqual([DEFAULT_MAX_MESSAGE, SINGLE_LINE_MESSAGE]);
  });

  it('shows the messages it is given', () => {
    const custom = singleLineText(2, { max: 'too long', pattern: 'no controls' });
    expect(messages(custom, `abc\n`)).toEqual(['too long', 'no controls']);
  });
});

describe('multiLineText', () => {
  const schema = multiLineText(5);
  const allowed = [0x09, 0x0a, 0x0d];
  const refused = [...range(0x00, 0x1f), ...range(0x7f, 0x9f)].filter((code) => !allowed.includes(code));

  it('accepts text up to the limit and refuses one character more', () => {
    expect(messages(schema, 'a'.repeat(5))).toEqual([]);
    expect(messages(schema, 'a'.repeat(6))).toEqual([DEFAULT_MAX_MESSAGE]);
  });

  it.each(cases(allowed))('accepts %s', (_label, code) => {
    expect(messages(schema, char(code))).toEqual([]);
  });

  it.each(cases(refused))('refuses %s with the control character message', (_label, code) => {
    expect(messages(schema, char(code))).toEqual([MULTI_LINE_MESSAGE]);
  });

  it('reports the length before the control character', () => {
    expect(messages(schema, `${'a'.repeat(6)}\u0000`)).toEqual([DEFAULT_MAX_MESSAGE, MULTI_LINE_MESSAGE]);
  });

  it('shows the messages it is given', () => {
    const custom = multiLineText(2, { max: 'too long', pattern: 'no controls' });
    expect(messages(custom, `abc\u0000`)).toEqual(['too long', 'no controls']);
  });
});
