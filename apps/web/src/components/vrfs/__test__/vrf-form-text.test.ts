// Proves the hub VRF forms refuse markers in a new name or description and leave an unchanged stored value out of the update body.
import { UpdateVrfRequestSchema } from '@repo/api-client';
import { describe, expect, it } from 'vitest';
import { emptyVrfForm, vrfEditFormSchema, vrfEditRequestBody, vrfFormSchema, type VrfFormData } from '../vrf-form';

const stored = { name: 'prod/a', description: 'rack 3/row', rd: null };

function form(overrides: Partial<VrfFormData>): VrfFormData {
  return { ...emptyVrfForm, name: 'prod', ...overrides };
}

describe('vrfFormSchema text fields', () => {
  it('refuses a marker or direction control in a new name or description', () => {
    expect(vrfFormSchema.safeParse(form({ name: 'prod/a' })).success).toBe(false);
    expect(vrfFormSchema.safeParse(form({ name: '<b>x</b>' })).success).toBe(false);
    expect(vrfFormSchema.safeParse(form({ description: 'a "quoted" note' })).success).toBe(false);
    expect(vrfFormSchema.safeParse(form({ description: 'note\u2069' })).success).toBe(false);
    expect(vrfFormSchema.parse(form({ name: '  prod  ', description: ' note ' }))).toMatchObject({
      name: 'prod',
      description: 'note',
    });
  });
});

describe('vrfEditFormSchema text fields', () => {
  const schema = vrfEditFormSchema(stored);

  it('keeps unchanged stored values and rejects changed ones', () => {
    expect(schema.safeParse(form({ name: 'prod/a', description: 'rack 3/row' })).success).toBe(true);
    expect(schema.safeParse(form({ name: 'prod/b', description: 'rack 3/row' })).success).toBe(false);
    expect(schema.safeParse(form({ name: 'prod/a', description: 'rack 4/row' })).success).toBe(false);
  });
});

describe('vrfEditRequestBody', () => {
  it('omits an unchanged name and description', () => {
    const body = vrfEditRequestBody(form({ name: ' prod/a ', description: 'rack 3/row' }), stored);
    expect(body).toEqual({ zoneId: null });
    expect(UpdateVrfRequestSchema.safeParse(body).success).toBe(true);
  });

  it('sends a changed name and description, and null for a cleared description', () => {
    const changed = vrfEditRequestBody(form({ name: 'prod-b', description: 'customer a' }), stored);
    expect(changed).toEqual({ name: 'prod-b', description: 'customer a', zoneId: null });
    expect(UpdateVrfRequestSchema.safeParse(changed).success).toBe(true);
    expect(vrfEditRequestBody(form({ name: 'prod/a', description: '' }), stored)).toEqual({
      description: null,
      zoneId: null,
    });
  });

  it('sends the route distinguisher only when it changed', () => {
    const withRd = { ...stored, rd: '65000:1' };
    expect(vrfEditRequestBody(form({ name: 'prod/a', description: 'rack 3/row', rd: '65000:1' }), withRd)).toEqual({
      zoneId: null,
    });
    expect(vrfEditRequestBody(form({ name: 'prod/a', description: 'rack 3/row', rd: '' }), withRd)).toEqual({
      rd: null,
      zoneId: null,
    });
  });
});
