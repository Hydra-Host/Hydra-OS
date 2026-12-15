import { describe, expect, it } from 'vitest';
import { uuidVariants } from '..';

const CANONICAL = '9824ba56-e2b5-5aac-a051-9c545ac4df92';
const SWAPPED = '56ba2498-b5e2-ac5a-a051-9c545ac4df92';

describe('uuidVariants', () => {
  it.each([CANONICAL, '9824BA56-E2B5-5AAC-A051-9C545AC4DF92', '9824ba56e2b55aaca0519c545ac4df92', ` ${CANONICAL} `])(
    'returns the canonical and the smbios byte-swapped form for %j',
    (input) => {
      expect(uuidVariants(input)).toEqual([CANONICAL, SWAPPED]);
    },
  );

  it('swaps back to the original from the swapped form', () => {
    expect(uuidVariants(SWAPPED)).toEqual([SWAPPED, CANONICAL]);
  });

  it('collapses a value whose swapped form is itself', () => {
    expect(uuidVariants('00000000-0000-0000-0000-000000000000')).toEqual(['00000000-0000-0000-0000-000000000000']);
  });

  it.each(['', 'not-a-uuid', '9824ba56-e2b5-5aac-a051', 'aa:bb:cc:dd:ee:01', `${CANONICAL}00`])(
    'returns [] for %j',
    (input) => {
      expect(uuidVariants(input)).toEqual([]);
    },
  );
});
