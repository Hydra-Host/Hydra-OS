import { describe, expect, it } from 'vitest';
import { isRoleVersionConflict, loadedRoleVersion } from '../role-conflict';

describe('isRoleVersionConflict', () => {
  it('recognizes a refused response with status 409', () => {
    expect(isRoleVersionConflict({ status: 409, body: { message: 'changed' } })).toBe(true);
  });

  it('does not treat another status or a plain error as a conflict', () => {
    expect(isRoleVersionConflict({ status: 403, body: {} })).toBe(false);
    expect(isRoleVersionConflict(new Error('network'))).toBe(false);
    expect(isRoleVersionConflict(null)).toBe(false);
  });
});

describe('loadedRoleVersion', () => {
  it('returns an ISO string for the string a JSON response carries', () => {
    const body = JSON.parse(JSON.stringify({ updatedAt: new Date('2026-01-01T00:00:00.000Z') }));
    expect(typeof body.updatedAt).toBe('string');
    expect(loadedRoleVersion(body.updatedAt)).toBe('2026-01-01T00:00:00.000Z');
  });

  it('returns an ISO string for a date', () => {
    expect(loadedRoleVersion(new Date('2026-01-01T00:00:00.000Z'))).toBe('2026-01-01T00:00:00.000Z');
  });
});
