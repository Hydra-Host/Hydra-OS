// proves every bulk-upsert table is guarded by create and update keys that exist in the permission catalog
import { operatorScopeKeys } from '@repo/auth/rbac';
import { MAIN_APP_PERMISSIONS } from 'src/permissions/permissions.constants';
import { describe, expect, it } from 'vitest';
import { BULK_UPSERT_TABLES } from '../bulk-upsert.tables';

describe('BULK_UPSERT_TABLES', () => {
  const keys = MAIN_APP_PERMISSIONS.map((permission) => `${permission.resource}:${permission.action}`);

  it('has its own write key in the operator scope, so no tenant role can hold it', () => {
    expect(operatorScopeKeys(MAIN_APP_PERMISSIONS)).toContain('bulk-upsert:write');
  });

  it.each(Object.entries(BULK_UPSERT_TABLES))('%s is guarded by create and update keys', (_table, resource) => {
    expect(keys).toEqual(expect.arrayContaining([`${resource}:create`, `${resource}:update`]));
  });
});
