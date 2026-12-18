import { describe, expect, it } from 'vitest';
import {
  CreateManufacturerRequestSchema,
  HubUpdateManufacturerRequestSchema,
  ManufacturerSchema,
  UpdateManufacturerRequestSchema,
} from '../manufacturers';
import { SLUG_MESSAGE } from '../slug';

const A = '11111111-1111-4111-8111-111111111111';

const manufacturer = {
  id: A,
  name: 'Dell',
  slug: 'dell',
  description: null,
  deviceModelCount: 3,
  createdAt: '2026-09-23T00:00:00.000Z',
  updatedAt: '2026-09-23T00:00:00.000Z',
};

describe('ManufacturerSchema', () => {
  it('parses a list item, coerces dates and allows a null slug', () => {
    const parsed = ManufacturerSchema.parse({ ...manufacturer, slug: null });

    expect(parsed.createdAt).toBeInstanceOf(Date);
    expect(parsed.slug).toBeNull();
  });

  it('drops vendor contact data from the tenant read', () => {
    const parsed = ManufacturerSchema.parse({ ...manufacturer, contactCount: 1, contacts: [] });

    expect(parsed).not.toHaveProperty('contactCount');
    expect(parsed).not.toHaveProperty('contacts');
  });

  it('rejects negative counts', () => {
    expect(ManufacturerSchema.safeParse({ ...manufacturer, deviceModelCount: -1 }).success).toBe(false);
  });
});

describe('Create and update requests', () => {
  it('trims the name, rejects an empty one and accepts an omitted or null slug', () => {
    expect(CreateManufacturerRequestSchema.parse({ name: '  Dell ' })).toEqual({ name: 'Dell' });
    expect(CreateManufacturerRequestSchema.safeParse({ name: '   ' }).success).toBe(false);
    expect(UpdateManufacturerRequestSchema.parse({ slug: null })).toEqual({ slug: null });
  });

  it.each(['Space Slash /Q# 1', 'Bad Slug /?? ## zo5', 'Super_Micro', 'super--micro', '-dell', 'DELL'])(
    'rejects %j, which the auto-derived slugify path could never produce, on create and update',
    (slug) => {
      expect(CreateManufacturerRequestSchema.safeParse({ name: 'Super Micro', slug }).success).toBe(false);
      expect(UpdateManufacturerRequestSchema.safeParse({ slug }).success).toBe(false);
    },
  );

  it('names the required slug format in the error so a form can show it inline', () => {
    const result = CreateManufacturerRequestSchema.safeParse({ name: 'Super Micro', slug: 'Space Slash /Q# 1' });

    expect(result.error?.issues[0]?.message).toBe(SLUG_MESSAGE);
  });

  it('rejects a hub update that sets no field, and accepts one that only clears a field', () => {
    const result = HubUpdateManufacturerRequestSchema.safeParse({});

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe('At least one field is required');
    expect(HubUpdateManufacturerRequestSchema.parse({ description: null })).toEqual({ description: null });
  });

  it('keeps accepting an empty update on the plain schema the admin API and hydra-infra reuse', () => {
    expect(UpdateManufacturerRequestSchema.parse({})).toEqual({});
  });

  it('accepts a kebab-case slug and still trims it', () => {
    expect(CreateManufacturerRequestSchema.parse({ name: 'Super Micro', slug: '  super-micro ' })).toEqual({
      name: 'Super Micro',
      slug: 'super-micro',
    });
    expect(UpdateManufacturerRequestSchema.parse({ slug: 'super-micro' })).toEqual({ slug: 'super-micro' });
  });

  it('keeps omitted meaning derive and null meaning clear, and rejects a blank slug as neither', () => {
    expect(CreateManufacturerRequestSchema.parse({ name: 'Super Micro' })).toEqual({ name: 'Super Micro' });
    expect(UpdateManufacturerRequestSchema.parse({ name: 'Super Micro' })).toEqual({ name: 'Super Micro' });
    expect(CreateManufacturerRequestSchema.parse({ name: 'Super Micro', slug: null })).toEqual({
      name: 'Super Micro',
      slug: null,
    });
    expect(CreateManufacturerRequestSchema.safeParse({ name: 'Super Micro', slug: '   ' }).success).toBe(false);
    expect(UpdateManufacturerRequestSchema.safeParse({ slug: '' }).success).toBe(false);
  });
});
