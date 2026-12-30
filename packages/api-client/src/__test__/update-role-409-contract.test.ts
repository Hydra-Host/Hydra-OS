import { describe, expect, it } from 'vitest';
import { contract } from '../contract/index';
import { ErrorResponseSchema } from '../schemas/index';

describe('updateRolePermissions 409', () => {
  it('declares the error response body for a refused stale edit', () => {
    expect(contract.updateRolePermissions.responses[409]).toBe(ErrorResponseSchema);
  });
});
