// every plugin management route can answer plugin setting values, so each one is a secret response.
import { SECRET_RESPONSE } from '@hydrahost/plugin-sdk/nest';
import { describe, expect, it } from 'vitest';

import { PluginManagementController } from '../plugin-management.controller';

const HANDLERS: (keyof PluginManagementController)[] = [
  'getState',
  'edit',
  'editBatch',
  'discard',
  'check',
  'apply',
  'listRevisions',
  'rollback',
];

describe('PluginManagementController', () => {
  it.each(HANDLERS)('marks %s as a secret response', (handler) => {
    expect(Reflect.getMetadata(SECRET_RESPONSE, PluginManagementController.prototype[handler])).toBe(true);
  });

  it('has no handler outside the marked list', () => {
    const declared = Object.getOwnPropertyNames(PluginManagementController.prototype).filter(
      (name) => name !== 'constructor',
    );

    expect(declared.sort()).toEqual([...HANDLERS].sort());
  });
});
