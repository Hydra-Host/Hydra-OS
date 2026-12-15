import { describe, expect, it } from 'vitest';
import { toHostname } from '..';
import vectors from '../hostname.vectors.json';

const RFC1123_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

describe('toHostname', () => {
  it.each(vectors.toHostname)('maps "$input" to "$output"', ({ input, output }) => {
    expect(toHostname(input)).toBe(output);
  });

  it.each(vectors.toHostname)('is idempotent for "$input"', ({ input }) => {
    expect(toHostname(toHostname(input))).toBe(toHostname(input));
  });

  it.each(vectors.toHostname)('yields a valid RFC 1123 label for "$input"', ({ input }) => {
    expect(toHostname(input)).toMatch(RFC1123_LABEL);
  });
});
