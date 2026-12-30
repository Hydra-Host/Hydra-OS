import { describe, expect, it } from 'vitest';
import { isRescueEligibleStatus, RESCUE_ELIGIBLE_STATUSES } from '../rescue-mode';

describe('isRescueEligibleStatus', () => {
  it.each(RESCUE_ELIGIBLE_STATUSES)('allows %s', (status) => {
    expect(isRescueEligibleStatus(status)).toBe(true);
  });

  it.each(['provisioning', 'deprovisioning', 'rebooting', 'inventory', 'queued', '', null, undefined])(
    'rejects %s',
    (status) => {
      expect(isRescueEligibleStatus(status)).toBe(false);
    },
  );
});
