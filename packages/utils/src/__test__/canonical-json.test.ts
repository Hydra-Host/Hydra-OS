import { describe, expect, it } from 'vitest';

import { canonicalJson } from '../canonical-json';

describe('canonicalJson', () => {
  it('sorts object keys at every depth, whatever the insertion order', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it('drops an object member whose value is undefined', () => {
    expect(canonicalJson({ a: 1, gone: undefined })).toBe('{"a":1}');
  });

  it('turns an undefined array element into null', () => {
    expect(canonicalJson([1, undefined, { a: undefined }])).toBe('[1,null,{}]');
  });

  it('does not normalise a Date: it encodes as an empty object, so callers round-trip through JSON first', () => {
    expect(canonicalJson({ at: new Date(0) })).toBe('{"at":{}}');
    expect(canonicalJson(JSON.parse(JSON.stringify({ at: new Date(0) })))).toBe('{"at":"1970-01-01T00:00:00.000Z"}');
  });
});
