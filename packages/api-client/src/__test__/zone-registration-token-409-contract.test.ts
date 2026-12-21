import { describe, expect, it } from 'vitest';
import { contract } from '../contract/index';

const TOKEN_ID = '22222222-2222-4222-8222-222222222222';

describe('mintZoneRegistrationToken 409', () => {
  const schema = contract.mintZoneRegistrationToken.responses[409];

  it('accepts the pending-approval error body', () => {
    expect(schema.safeParse({ statusCode: 409, message: 'Zone is pending approval', error: 'Conflict' }).success).toBe(
      true,
    );
  });

  it('accepts the existing-token conflict body', () => {
    expect(schema.safeParse({ message: 'in flight', existingTokenId: TOKEN_ID }).success).toBe(true);
  });

  it('rejects a body with no message', () => {
    expect(schema.safeParse({ statusCode: 409 }).success).toBe(false);
  });
});
