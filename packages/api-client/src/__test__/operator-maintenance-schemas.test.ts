// Proves the operator maintenance routes are internal, keep the admin body shapes, and that the zone and
// server window records differ only by their target key.
import { describe, expect, it } from 'vitest';
import { operatorMaintenanceRoutes } from '../contract/operator-maintenance';
import {
  OperatorEnableMaintenanceRequestSchema,
  OperatorServerMaintenanceRecordSchema,
  OperatorUpdateMaintenanceRequestSchema,
  OperatorZoneMaintenanceRecordSchema,
} from '../schemas/operator-maintenance';

const WINDOW = {
  id: 'w1',
  reason: 'RMA',
  message: null,
  expectedEndAt: null,
  enabledAt: '2026-12-01T10:00:00.000Z',
  enabledByEmail: 'staff@hydra.test',
  disabledAt: null,
  disabledByEmail: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
};

describe('operator maintenance contract', () => {
  it('declares ten internal routes, five per target', () => {
    const routes = Object.values(operatorMaintenanceRoutes);

    expect(routes).toHaveLength(10);
    expect(routes.filter(({ path }) => path.startsWith('/operator/servers/'))).toHaveLength(5);
    expect(routes.filter(({ path }) => path.startsWith('/operator/zones/'))).toHaveLength(5);
    for (const route of routes) {
      expect(route.metadata).toEqual({ visibility: 'internal' });
      expect(route.summary).toBeTruthy();
      expect(route.description).toBeTruthy();
    }
  });

  it('accepts the admin enable body and rejects an empty reason or an offset-less end', () => {
    expect(
      OperatorEnableMaintenanceRequestSchema.safeParse({
        reason: 'RMA',
        message: 'note',
        expectedEndAt: '2026-12-02T10:00:00+02:00',
      }).success,
    ).toBe(true);
    expect(OperatorEnableMaintenanceRequestSchema.safeParse({ reason: '' }).success).toBe(false);
    expect(
      OperatorEnableMaintenanceRequestSchema.safeParse({ reason: 'x', expectedEndAt: '2026-12-02 10:00' }).success,
    ).toBe(false);
  });

  it('lets an update clear the message and the expected end with null and ignores unknown keys', () => {
    const parsed = OperatorUpdateMaintenanceRequestSchema.parse({ message: null, expectedEndAt: null, enabledBy: 'x' });

    expect(parsed).toEqual({ message: null, expectedEndAt: null });
  });

  it('keys a server window by deviceId and a zone window by zoneId', () => {
    expect(OperatorServerMaintenanceRecordSchema.safeParse({ ...WINDOW, deviceId: 'd1' }).success).toBe(true);
    expect(OperatorZoneMaintenanceRecordSchema.safeParse({ ...WINDOW, zoneId: 'z1' }).success).toBe(true);
    expect(OperatorServerMaintenanceRecordSchema.safeParse({ ...WINDOW, zoneId: 'z1' }).success).toBe(false);
    expect(OperatorZoneMaintenanceRecordSchema.safeParse({ ...WINDOW, deviceId: 'd1' }).success).toBe(false);
  });

  it('drops the key of the other target when a record carries both', () => {
    const both = { ...WINDOW, deviceId: 'd1', zoneId: 'z1' };

    expect(OperatorServerMaintenanceRecordSchema.parse(both)).toEqual({ ...WINDOW, deviceId: 'd1' });
    expect(OperatorZoneMaintenanceRecordSchema.parse(both)).toEqual({ ...WINDOW, zoneId: 'z1' });
  });
});
