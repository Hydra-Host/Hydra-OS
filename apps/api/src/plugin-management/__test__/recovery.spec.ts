// recoveryOf reduces the database layer switch to the recovery value of the state and the boot record.
import type { DbLayerSwitch } from '@hydrahost/plugins-config';
import { describe, expect, it } from 'vitest';

import { type Recovery, recoveryOf } from '../recovery';

const CASES: [DbLayerSwitch, Recovery][] = [
  [{ mode: 'applied' }, null],
  [{ mode: 'off' }, 'off'],
  [{ mode: 'pinned', revision: 3 }, 3],
];

describe('recoveryOf', () => {
  it.each(CASES)('for %o is %s', (switchValue, expected) => {
    expect(recoveryOf(switchValue)).toBe(expected);
  });
});
