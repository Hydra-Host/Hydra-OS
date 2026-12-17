import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';

import { deriveSlug } from '../slug';

describe('deriveSlug', () => {
  it('slugifies a normal name', () => {
    expect(deriveSlug('Region', 'North America')).toBe('north-america');
    expect(deriveSlug('Manufacturer', 'AMD, Inc.')).toBe('amd-inc');
  });

  it('rejects an all-punctuation name, naming the entity', () => {
    expect(() => deriveSlug('Region', '!!!')).toThrow(BadRequestException);
    expect(() => deriveSlug('Region', '!!!')).toThrow('Region name "!!!" produces an empty slug');
  });
});
