import { describe, expect, it } from 'vitest';

import { toDnsLabel } from '../dns-label';
import { toDnsLabel as reexportedToDnsLabel } from '../dns-server.service';

describe('toDnsLabel', () => {
  it.each([
    ['BRIDGE-001', 'bridge-001'],
    ['bridge_a.example.com', 'bridge-a'],
    ['My_Host__01.Example.COM', 'my-host--01'],
    ['host.', 'host'],
    ['.leading-dot', ''],
    ['_', '-'],
    ['plain', 'plain'],
    ['', ''],
  ])('%j -> %j', (input, expected) => {
    expect(toDnsLabel(input)).toBe(expected);
  });

  it('is the function dns-server.service re-exports', () => {
    expect(reexportedToDnsLabel).toBe(toDnsLabel);
  });
});
