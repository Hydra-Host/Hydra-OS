import { describe, expect, it } from 'vitest';

import { uniqueNames } from '../display';

describe('uniqueNames', () => {
  it('returns each name once, in first-seen order', () => {
    expect(uniqueNames([{ name: 'b' }, { name: 'a' }, { name: 'b' }])).toEqual(['b', 'a']);
  });

  it('skips a row with no name', () => {
    expect(uniqueNames([{ name: 'a' }, {}, { name: undefined }])).toEqual(['a']);
  });

  it('returns no names for a missing list', () => {
    expect(uniqueNames(undefined)).toEqual([]);
  });
});
