// Proves every mutating maintenance route carries an audit intent that the catalog classifies as mutating,
// and that the read routes carry none.
import { Reflector } from '@nestjs/core';
import { isMutatingPermission, permissionKey } from '@repo/auth/rbac';
import { AUDIT_ACTION_KEY, type AuditActionOptions } from 'src/event-log/audit-action.decorator';
import { MAIN_APP_PERMISSIONS } from 'src/permissions/permissions.constants';
import { describe, expect, it } from 'vitest';
import { OperatorMaintenanceController } from '../operator-maintenance.controller';

const prototype = OperatorMaintenanceController.prototype;
const auditOf = (handler: () => unknown) => new Reflector().get<AuditActionOptions | undefined>(AUDIT_ACTION_KEY, handler);

describe('OperatorMaintenanceController audit intents', () => {
  const mutating = [
    { name: 'enableServer', handler: prototype.enableServer, actionKey: 'server-maintenance.enabled', resource: 'admin.servers' },
    { name: 'disableServer', handler: prototype.disableServer, actionKey: 'server-maintenance.disabled', resource: 'admin.servers' },
    { name: 'updateServer', handler: prototype.updateServer, actionKey: 'server-maintenance.updated', resource: 'admin.servers' },
    { name: 'enableZone', handler: prototype.enableZone, actionKey: 'zone-maintenance.enabled', resource: 'admin.zones' },
    { name: 'disableZone', handler: prototype.disableZone, actionKey: 'zone-maintenance.disabled', resource: 'admin.zones' },
    { name: 'updateZone', handler: prototype.updateZone, actionKey: 'zone-maintenance.updated', resource: 'admin.zones' },
  ];

  it.each(mutating)('gives $name an intent the catalog classifies as mutating', ({ handler, actionKey, resource }) => {
    const options = auditOf(handler);

    expect(options).toEqual({ actionKey, resource, action: 'maintenance' });
    expect(isMutatingPermission(MAIN_APP_PERMISSIONS, permissionKey(resource, 'maintenance'))).toBe(true);
  });

  it.each([
    ['getServerStatus', prototype.getServerStatus],
    ['listServerHistory', prototype.listServerHistory],
    ['getZoneStatus', prototype.getZoneStatus],
    ['listZoneHistory', prototype.listZoneHistory],
  ])('leaves the read route %s without an audit intent', (_name, handler) => {
    expect(auditOf(handler)).toBeUndefined();
  });
});
