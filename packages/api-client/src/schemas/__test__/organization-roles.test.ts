import { describe, expect, it } from 'vitest';
import { OrganizationMemberRoleSchema, UpdateRolePermissionsRequestSchema } from '../organization-roles';

describe('OrganizationMemberRoleSchema', () => {
  it('requires active member and pending invitation counts for archive controls', () => {
    const role = {
      id: 'role-1',
      name: 'Billing',
      slug: 'billing',
      description: null,
      isSystem: false,
      isOwnerCapable: false,
      organizationId: 'org-1',
      templateId: null,
      rolePermissions: [],
      _count: { members: 0, invitations: 2 },
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    expect(OrganizationMemberRoleSchema.parse(role)._count).toEqual({ members: 0, invitations: 2 });
    expect(() =>
      OrganizationMemberRoleSchema.parse({
        ...role,
        _count: { members: 0 },
      }),
    ).toThrow();
  });
});

describe('UpdateRolePermissionsRequestSchema', () => {
  it('rejects a body that carries only the expected version', () => {
    expect(UpdateRolePermissionsRequestSchema.safeParse({ expectedUpdatedAt: '2026-01-01T00:00:00.000Z' }).success).toBe(
      false,
    );
  });

  it('accepts the expected version next to an updatable field and keeps it as a date-time string', () => {
    const parsed = UpdateRolePermissionsRequestSchema.parse({
      name: 'Billing',
      expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(parsed.expectedUpdatedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('accepts an updatable field without the expected version', () => {
    expect(UpdateRolePermissionsRequestSchema.parse({ permissions: ['device:read'] }).expectedUpdatedAt).toBeUndefined();
  });

  it.each([[null], [0], [true], ['']])('rejects the non-date expected version %j', (value) => {
    expect(UpdateRolePermissionsRequestSchema.safeParse({ name: 'Billing', expectedUpdatedAt: value }).success).toBe(
      false,
    );
  });

  it('rejects an unparseable expected version', () => {
    expect(UpdateRolePermissionsRequestSchema.safeParse({ name: 'Billing', expectedUpdatedAt: 'not-a-date' }).success).toBe(
      false,
    );
  });
});
