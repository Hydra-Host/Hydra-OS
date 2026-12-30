import { UpdatePrefixRequestSchema } from '@repo/api-client';
import { describe, expect, it } from 'vitest';
import {
  PREFIX_FORM_DEFAULTS,
  type PrefixFormData,
  prefixFormSchema,
  toPrefixEditPayload,
  toPrefixPayload,
} from './-prefix-form';

describe('toPrefixPayload', () => {
  it('sends null for every blank optional field', () => {
    expect(toPrefixPayload(PREFIX_FORM_DEFAULTS)).toEqual({
      status: 'ACTIVE',
      role: null,
      zoneId: null,
      vrfId: null,
      parentId: null,
      prefixRoleId: null,
      description: null,
    });
  });

  it('passes filled fields through', () => {
    const data: PrefixFormData = {
      status: 'RESERVED',
      role: 'MANAGEMENT',
      zoneId: 'zone-1',
      vrfId: 'vrf-1',
      parentId: 'prefix-1',
      prefixRoleId: 'role-1',
      description: 'mgmt',
    };
    expect(toPrefixPayload(data)).toEqual(data);
  });

  it('maps every schema field', () => {
    expect(Object.keys(toPrefixPayload(PREFIX_FORM_DEFAULTS)).sort()).toEqual(
      Object.keys(prefixFormSchema.shape).sort(),
    );
  });
});

describe('prefix description', () => {
  const withDescription = (description: string): PrefixFormData => ({ ...PREFIX_FORM_DEFAULTS, description });

  it('refuses markers and direction controls and trims a plain description', () => {
    expect(prefixFormSchema.safeParse(withDescription('<b>x</b>')).success).toBe(false);
    expect(prefixFormSchema.safeParse(withDescription('rack 3/row')).success).toBe(false);
    expect(prefixFormSchema.safeParse(withDescription('note\u2066')).success).toBe(false);
    expect(prefixFormSchema.parse(withDescription('  mgmt  ')).description).toBe('mgmt');
  });

  it('leaves an unchanged description out of the update payload', () => {
    const payload = toPrefixEditPayload(withDescription(' rack 3/row '), 'rack 3/row');
    expect(payload).not.toHaveProperty('description');
    expect(UpdatePrefixRequestSchema.safeParse(payload).success).toBe(true);
  });

  it('sends a changed description, and null for a cleared one', () => {
    expect(toPrefixEditPayload(withDescription('mgmt'), 'rack 3/row')).toHaveProperty('description', 'mgmt');
    expect(toPrefixEditPayload(withDescription(''), 'rack 3/row')).toHaveProperty('description', null);
    expect(toPrefixEditPayload(withDescription(''), null)).not.toHaveProperty('description');
  });
});
