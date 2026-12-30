// Proves the project edit form refuses markers in a new name and leaves an unchanged stored name out of the update body.
import { UpdateDeploymentProjectRequestSchema } from '@repo/api-client';
import { describe, expect, it } from 'vitest';
import { editProjectFormSchemaFor, editProjectRequestBody } from '../deployment-project-form';

describe('project edit form', () => {
  it('refuses a marker, a slash or a direction control in a new name', () => {
    const schema = editProjectFormSchemaFor('Fleet A');
    expect(schema.safeParse({ name: '<b>x</b>', isDefault: false }).success).toBe(false);
    expect(schema.safeParse({ name: 'Fleet/B', isDefault: false }).success).toBe(false);
    expect(schema.safeParse({ name: 'Fleet\u2067', isDefault: false }).success).toBe(false);
    expect(schema.parse({ name: '  Fleet B  ', isDefault: false }).name).toBe('Fleet B');
  });

  it('keeps an unchanged stored name and rejects a changed one', () => {
    const schema = editProjectFormSchemaFor('Fleet/A');
    expect(schema.safeParse({ name: ' Fleet/A ', isDefault: true }).success).toBe(true);
    expect(schema.safeParse({ name: 'Fleet/B', isDefault: true }).success).toBe(false);
  });

  it('omits an unchanged name from the update body and sends a changed one', () => {
    const unchanged = editProjectRequestBody({ name: 'Fleet/A', isDefault: true }, { name: 'Fleet/A' });
    expect(unchanged).toEqual({ isDefault: true });
    expect(UpdateDeploymentProjectRequestSchema.safeParse(unchanged).success).toBe(true);

    const changed = editProjectRequestBody({ name: 'Fleet B', isDefault: false }, { name: 'Fleet/A' });
    expect(changed).toEqual({ name: 'Fleet B', isDefault: false });
    expect(UpdateDeploymentProjectRequestSchema.safeParse(changed).success).toBe(true);
  });
});
