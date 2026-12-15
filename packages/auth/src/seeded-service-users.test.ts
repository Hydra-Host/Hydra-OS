import { describe, expect, it } from 'vitest';

import {
  EGRESS_READER_USER_EMAIL,
  OPERATOR_AUTOMATION_USER_EMAIL,
  SEEDED_SERVICE_USER_EMAILS,
} from './seeded-service-users.ts';

describe('seeded service users', () => {
  it('lists exactly the automation and egress reader service users the hub seed owns', () => {
    expect([...SEEDED_SERVICE_USER_EMAILS].sort()).toEqual(
      ['egress-reader@internal.brokkr', 'operator-automation@internal.brokkr'].sort(),
    );
    expect(SEEDED_SERVICE_USER_EMAILS.has(OPERATOR_AUTOMATION_USER_EMAIL)).toBe(true);
    expect(SEEDED_SERVICE_USER_EMAILS.has(EGRESS_READER_USER_EMAIL)).toBe(true);
  });
});
