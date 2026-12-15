// Pins toDnsLabel to the leftmost label of split('.')[0], lowercased with underscores as hyphens.
import { describe, expect, it } from 'vitest';

import { toDnsLabel } from '../dns-label.js';

function reference(hostname: string): string {
  if (!hostname) return '';
  return (hostname.split('.')[0] ?? '').toLowerCase().replace(/_/g, '-');
}

function corpus(alphabet: readonly string[], maxLength: number): string[] {
  const out = [''];
  let frontier = [''];
  for (let length = 1; length <= maxLength; length += 1) {
    frontier = frontier.flatMap((prefix) => alphabet.map((char) => prefix + char));
    for (const name of frontier) out.push(name);
  }
  return out;
}

describe('toDnsLabel leftmost label', () => {
  it.each([
    ['', ''],
    ['plain', 'plain'],
    ['a.b', 'a'],
    ['a.b.c', 'a'],
    ['.a', ''],
    ['a.', 'a'],
    ['..', ''],
    ['x\n.y', 'x\n'],
    ['Host_01.Example.COM', 'host-01'],
    ['UPPER_case', 'upper-case'],
  ])('%j -> %j', (input, expected) => {
    expect(toDnsLabel(input)).toBe(expected);
  });

  it('matches split on every short name over dots, case, underscores, NUL and newline', () => {
    const names = corpus(['a', 'B', '.', '_', '\0', '\n'], 5);
    expect(names).toHaveLength(9331);
    expect(names.find((name) => toDnsLabel(name) !== reference(name))).toBeUndefined();
  });
});
