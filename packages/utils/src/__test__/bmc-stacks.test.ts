import { describe, expect, it } from 'vitest';

import { BMC_STACK_IDS, isBmcStackId } from '../bmc-stacks';
import { isOneOf } from '../type-guards';

const PAIR = ['a', 'b'] as const;

describe('isOneOf', () => {
  it.each(['a', 'b'])('accepts the member %s', (value) => {
    expect(isOneOf(PAIR, value)).toBe(true);
  });

  it.each<unknown>(['c', 'A', '', 1, null, undefined, {}])('rejects %s', (value) => {
    expect(isOneOf(PAIR, value)).toBe(false);
  });
});

describe('BMC_STACK_IDS', () => {
  it('holds the ten v1 stacks in append order', () => {
    expect(BMC_STACK_IDS).toEqual([
      'idrac9',
      'xcc2',
      'ilo4',
      'cisco-cbmc',
      'supermicro',
      'supermicro-openbmc',
      'ami-megarac',
      'aivres-ast2600',
      'aivres-openbmc',
      'unknown',
    ]);
  });

  it('spells every id as a kebab slug without the word stack', () => {
    for (const id of BMC_STACK_IDS) {
      expect(id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(id).not.toContain('stack');
    }
  });

  it.each([...BMC_STACK_IDS])('isBmcStackId accepts %s', (id) => {
    expect(isBmcStackId(id)).toBe(true);
  });

  it.each(['xcc3', 'cimc', 'idrac10', 'Supermicro', 'idrac9 ', ''])('isBmcStackId rejects %s', (value) => {
    expect(isBmcStackId(value)).toBe(false);
  });
});
