import { describe, expect, it } from 'vitest';
import { checkStaffApiKeyExpiresIn, staffApiKeyMaxDays } from '../staff-api-key-policy.ts';

const DAY_MS = 86_400_000;

describe('staffApiKeyMaxDays', () => {
  it('defaults to 90 days when the setting is unset or empty', () => {
    expect(staffApiKeyMaxDays({})).toBe(90);
    expect(staffApiKeyMaxDays({ HYDRAOS_STAFF_API_KEY_MAX_DAYS: '' })).toBe(90);
  });

  it.each([
    ['1', 1],
    ['30', 30],
    ['365', 365],
  ])('reads %s as a whole number of days', (value, days) => {
    expect(staffApiKeyMaxDays({ HYDRAOS_STAFF_API_KEY_MAX_DAYS: value })).toBe(days);
  });

  it.each(['0', '366', '1.5', 'abc'])('throws for %s and names the setting', (value) => {
    expect(() => staffApiKeyMaxDays({ HYDRAOS_STAFF_API_KEY_MAX_DAYS: value })).toThrow(
      'HYDRAOS_STAFF_API_KEY_MAX_DAYS',
    );
  });
});

describe('checkStaffApiKeyExpiresIn', () => {
  it('refuses a missing expiration', () => {
    expect(checkStaffApiKeyExpiresIn(undefined, 90)).toEqual({
      ok: false,
      message: 'A staff API key needs an expiration',
    });
  });

  it('accepts exactly the maximum', () => {
    expect(checkStaffApiKeyExpiresIn(90 * DAY_MS, 90)).toEqual({ ok: true, expiresInMs: 7_776_000_000 });
  });

  it('accepts exactly one day', () => {
    expect(checkStaffApiKeyExpiresIn(DAY_MS, 90)).toEqual({ ok: true, expiresInMs: DAY_MS });
  });

  it.each([90 * DAY_MS + 1, DAY_MS - 1, 1.5, -DAY_MS, Number.NaN])('refuses %s milliseconds', (value) => {
    expect(checkStaffApiKeyExpiresIn(value, 90)).toEqual({
      ok: false,
      message: 'A staff API key expires in 1 to 90 days',
    });
  });
});
