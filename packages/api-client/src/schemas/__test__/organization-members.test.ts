import { describe, expect, it } from 'vitest';
import { OrganizationMembersQuerySchema } from '../organization-members';

describe('OrganizationMembersQuerySchema', () => {
  // `role` filters the legacy Member.role enum, which RBAC assignment never writes, while each row's
  // `role` is the assigned role's display name. A caller who trusts the filter gets rows whose badges
  // contradict it, so the description has to disclose the drift and name the filter that does match
  // the displayed role.
  it('documents that the legacy role filter can disagree with the displayed role', () => {
    const description = OrganizationMembersQuerySchema.shape.role.description ?? '';

    expect(description).toMatch(/legacy/i);
    expect(description).toMatch(/disagree/i);
    expect(description).toContain('sort=role');
    expect(description).toContain('filters=role:eq:');
    expect(description).toContain('null `assignedRoleId`');
    expect(description).toContain('both filters still select it');
  });

  it.each([
    [true, true],
    [false, false],
    ['true', true],
    ['false', false],
  ])('parses ownerTransferEligible %j as %s', (input, expected) => {
    expect(OrganizationMembersQuerySchema.parse({ ownerTransferEligible: input }).ownerTransferEligible).toBe(expected);
  });

  it('allows ownerTransferEligible to be omitted', () => {
    expect(OrganizationMembersQuerySchema.parse({}).ownerTransferEligible).toBeUndefined();
  });

  it.each(['yes', 'False', '', '2'])('rejects invalid ownerTransferEligible value %j', (ownerTransferEligible) => {
    expect(OrganizationMembersQuerySchema.safeParse({ ownerTransferEligible }).success).toBe(false);
  });
});
