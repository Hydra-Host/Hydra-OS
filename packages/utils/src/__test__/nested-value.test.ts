import { describe, expect, it } from 'vitest';

import { extractNestedValue } from '../nested-value';

describe('extractNestedValue', () => {
  const obj = {
    Members: [{ '@odata.id': '/redfish/v1/Systems/1' }],
    Status: { Health: 'OK' },
    error: { '@Message.ExtendedInfo': [{ Message: 'nope' }] },
  };

  it('traverses records and array indices', () => {
    expect(extractNestedValue(obj, 'Members_0_@odata.id')).toBe('/redfish/v1/Systems/1');
    expect(extractNestedValue(obj, 'Status_Health')).toBe('OK');
    expect(extractNestedValue(obj, 'error_@Message.ExtendedInfo_0_Message')).toBe('nope');
  });

  it('returns the default on misses', () => {
    expect(extractNestedValue(obj, 'Members_5_@odata.id')).toBeNull();
    expect(extractNestedValue(obj, 'Missing_Key', '_', 'fallback')).toBe('fallback');
    expect(extractNestedValue(null, 'a_b', '_', 'fallback')).toBe('fallback');
    expect(extractNestedValue(obj, '', '_', 'fallback')).toBe('fallback');
  });

  it('supports custom separators', () => {
    expect(extractNestedValue(obj, 'Status.Health', '.')).toBe('OK');
  });
});
