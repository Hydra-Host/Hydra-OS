import { describe, expect, it } from 'vitest';
import {
  CreatePrefixRequestSchema,
  CreateVlanRequestSchema,
  CreateVrfRequestSchema,
  UpdatePrefixRequestSchema,
  UpdateVlanRequestSchema,
  UpdateVrfRequestSchema,
  prefixDescriptionInputSchema,
  vlanNameInputSchema,
  vrfDescriptionInputSchema,
  vrfNameInputSchema,
} from '../ipam';

const messages = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
  result.error?.issues.map((issue) => issue.message) ?? [];

const REFUSED = [
  ['<b>x</b>', '< > /'],
  ['say "hi"', '"'],
  ["it's", "'"],
  ['a/b', '/'],
  ['a\\b', '\\'],
  ['a&amp;b', '&amp;'],
  ['a\u2066b', 'U+2066'],
  ['a\u202Ab', 'U+202A'],
] as const;

describe('VLAN name', () => {
  const base = { vid: 300 };

  it.each(REFUSED)('refuses %j on create and update', (name, tokens) => {
    const expected = [`VLAN name contains characters that are not allowed: ${tokens}`];
    expect(messages(CreateVlanRequestSchema.safeParse({ ...base, name }))).toEqual(expected);
    expect(messages(UpdateVlanRequestSchema.safeParse({ name }))).toEqual(expected);
  });

  it('trims a plain name and keeps its bounds', () => {
    expect(CreateVlanRequestSchema.parse({ ...base, name: '  edge-1 (rack 3)  ' }).name).toBe('edge-1 (rack 3)');
    expect(messages(CreateVlanRequestSchema.safeParse({ ...base, name: '   ' }))).toEqual(['VLAN name is required']);
    expect(messages(CreateVlanRequestSchema.safeParse({ ...base, name: 'a'.repeat(101) }))).toEqual([
      'VLAN name must be at most 100 characters',
    ]);
    expect(CreateVlanRequestSchema.safeParse({ ...base, name: 'a'.repeat(100) }).success).toBe(true);
  });

  it('keeps an unchanged stored name through the input schema and refuses a changed one', () => {
    const schema = vlanNameInputSchema('edge/1');
    expect(schema.parse(' edge/1 ')).toBe('edge/1');
    expect(schema.safeParse('edge/2').success).toBe(false);
  });
});

describe('VRF name and description', () => {
  it.each(REFUSED)('refuses %j as a name on create and update', (name, tokens) => {
    const expected = [`VRF name contains characters that are not allowed: ${tokens}`];
    expect(messages(CreateVrfRequestSchema.safeParse({ name }))).toEqual(expected);
    expect(messages(UpdateVrfRequestSchema.safeParse({ name }))).toEqual(expected);
  });

  it.each(REFUSED)('refuses %j as a description on create and update', (description, tokens) => {
    const expected = [`VRF description contains characters that are not allowed: ${tokens}`];
    expect(messages(CreateVrfRequestSchema.safeParse({ name: 'prod', description }))).toEqual(expected);
    expect(messages(UpdateVrfRequestSchema.safeParse({ description }))).toEqual(expected);
  });

  it('trims a plain description, accepts null on update and keeps the name bounds', () => {
    expect(CreateVrfRequestSchema.parse({ name: 'prod', description: '  customer a  ' }).description).toBe(
      'customer a',
    );
    expect(UpdateVrfRequestSchema.parse({ description: null }).description).toBeNull();
    expect(messages(CreateVrfRequestSchema.safeParse({ name: '  ' }))).toEqual(['VRF name is required']);
    expect(messages(CreateVrfRequestSchema.safeParse({ name: 'a'.repeat(101) }))).toEqual([
      'VRF name must be at most 100 characters',
    ]);
  });

  it('keeps an unchanged stored value through the input schemas and refuses a changed one', () => {
    expect(vrfNameInputSchema('prod/a').safeParse('prod/a').success).toBe(true);
    expect(vrfNameInputSchema('prod/a').safeParse('prod/b').success).toBe(false);
    expect(vrfDescriptionInputSchema('a/b').safeParse('a/b').success).toBe(true);
    expect(vrfDescriptionInputSchema('a/b').safeParse('a/c').success).toBe(false);
  });
});

describe('prefix description', () => {
  it.each(REFUSED)('refuses %j on create and update', (description, tokens) => {
    const expected = [`Prefix description contains characters that are not allowed: ${tokens}`];
    expect(messages(CreatePrefixRequestSchema.safeParse({ prefix: '10.0.0.0/24', description }))).toEqual(expected);
    expect(messages(UpdatePrefixRequestSchema.safeParse({ description }))).toEqual(expected);
  });

  it('trims a plain description and accepts null', () => {
    expect(CreatePrefixRequestSchema.parse({ prefix: '10.0.0.0/24', description: ' mgmt ' }).description).toBe('mgmt');
    expect(CreatePrefixRequestSchema.parse({ prefix: '10.0.0.0/24', description: null }).description).toBeNull();
    expect(UpdatePrefixRequestSchema.parse({ description: null }).description).toBeNull();
  });

  it('keeps an unchanged stored value through the input schema and refuses a changed one', () => {
    expect(prefixDescriptionInputSchema('rack 3/row').safeParse('rack 3/row').success).toBe(true);
    expect(prefixDescriptionInputSchema('rack 3/row').safeParse('rack 3/row 2').success).toBe(false);
  });
});
