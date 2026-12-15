import { describe, expect, it } from 'vitest';
import { formatAuditActor } from '../index';

describe('formatAuditActor', () => {
  it('gives the email, then the user id in parentheses', () => {
    expect(
      formatAuditActor({
        triggeredBy: 'user-1',
        triggeredByEmail: 'operator@example.com',
        organizationId: 'org-1',
        requestId: null,
        isStaff: true,
        extra: {},
      }),
    ).toBe('actor=operator@example.com (user-1)');
  });
});
