// The empty message of the device table: the permission message on a 403, the generic one otherwise.
import { describe, expect, it } from 'vitest';

import { devicesEmptyMessage } from '../devices-empty-message';

describe('devicesEmptyMessage', () => {
  it('names the device:read permission when the query was refused with 403', () => {
    expect(devicesEmptyMessage({ status: 403, body: { message: 'Forbidden' } })).toBe(
      'Viewing device metrics requires the device:read permission.',
    );
  });

  it.each([[{ status: 500 }], [{ status: 404 }], [new Error('network')], [null], [undefined]])(
    'shows the generic empty state for %j',
    (error) => {
      expect(devicesEmptyMessage(error)).toBe('No devices are available for monitoring.');
    },
  );
});
