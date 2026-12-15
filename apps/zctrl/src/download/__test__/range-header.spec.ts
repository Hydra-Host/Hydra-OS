// Pins the byte-range parsing the discovery download serves 206 responses from.
import { describe, expect, it } from 'vitest';

import { firstHeaderValue, parseRangeHeader } from '../range-header.js';

describe('parseRangeHeader', () => {
  it.each([
    ['bytes=0-99', { startByte: 0, endByte: 99 }],
    ['bytes=10-', { startByte: 10, endByte: 999 }],
    ['bytes=-100', { startByte: 900, endByte: 999 }],
    ['bytes=-5000', { startByte: 0, endByte: 999 }],
    ['bytes=990-5000', { startByte: 990, endByte: 999 }],
    ['bytes=5000-6000', { startByte: 999, endByte: 999 }],
    ['bytes=20-10', { startByte: 20, endByte: 20 }],
    ['bytes= 1 - 1 ', { startByte: 1, endByte: 1 }],
  ])('parses %j against a 1000-byte file', (header, expected) => {
    expect(parseRangeHeader(header, 1000)).toEqual(expected);
  });

  it.each(['items=0-1', 'bytes=5', 'bytes=-', 'bytes=a-1', 'bytes=1-b', 'bytes=-x'])('rejects %j', (header) => {
    expect(parseRangeHeader(header, 1000)).toBeNull();
  });
});

describe('firstHeaderValue', () => {
  it('reads a string, the first array entry, or nothing', () => {
    expect(firstHeaderValue('bytes=0-1')).toBe('bytes=0-1');
    expect(firstHeaderValue(['bytes=2-3', 'bytes=4-5'])).toBe('bytes=2-3');
    expect(firstHeaderValue([])).toBeNull();
    expect(firstHeaderValue(undefined)).toBeNull();
  });
});
