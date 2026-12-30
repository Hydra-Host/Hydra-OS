import { describe, expect, it } from 'vitest';

import { attributeRegistryEntrySchema } from '../attribute-registry.js';

describe('attributeRegistryEntrySchema', () => {
  it('reads numeric bounds', () => {
    expect(
      attributeRegistryEntrySchema.parse({
        AttributeName: 'MemTestLoops',
        LowerBound: 0,
        UpperBound: 10,
        ScalarIncrement: 1,
        MinLength: 0,
        MaxLength: 32,
      }),
    ).toMatchObject({ LowerBound: 0, UpperBound: 10, ScalarIncrement: 1, MinLength: 0, MaxLength: 32 });
  });

  it.each([
    ['omitted', { AttributeName: 'MemTestLoops' }],
    ['null', { LowerBound: null, UpperBound: null, ScalarIncrement: null, MinLength: null, MaxLength: null }],
    ['not a number', { LowerBound: '0', UpperBound: true, ScalarIncrement: {}, MinLength: [], MaxLength: '32' }],
  ])('reads %s bounds as null, which constrains nothing', (_label, entry) => {
    expect(attributeRegistryEntrySchema.parse(entry)).toMatchObject({
      LowerBound: null,
      UpperBound: null,
      ScalarIncrement: null,
      MinLength: null,
      MaxLength: null,
    });
  });

  it('keeps every other registry field', () => {
    expect(attributeRegistryEntrySchema.parse({ AttributeName: 'X', Type: 'Integer', ReadOnly: false })).toMatchObject({
      AttributeName: 'X',
      Type: 'Integer',
      ReadOnly: false,
    });
  });
});
