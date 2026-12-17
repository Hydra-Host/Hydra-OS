import { describe, expect, it } from 'vitest';

import { blankToNull } from '../blank-to-null';

describe('blankToNull', () => {
  it.each([undefined, null, '', ' ', '\t\n'])('maps %j to null', (value) => {
    expect(blankToNull(value)).toBeNull();
  });

  it('keeps a value with content as given, surrounding whitespace included', () => {
    expect(blankToNull(' NOC ')).toBe(' NOC ');
  });
});
