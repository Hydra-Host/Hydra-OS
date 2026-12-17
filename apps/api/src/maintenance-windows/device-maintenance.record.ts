import { conflictOnUniqueViolation } from '@repo/active-record';
import { z } from 'zod';

import { createMaintenanceWindowRecord } from './maintenance-window.record';
import { maintenanceWindowFields, openWindowData, type MaintenanceWindowInput } from './maintenance-window.shared';

const DeviceMaintenancePersistenceSchema = z.object({ ...maintenanceWindowFields, deviceId: z.string() });

export class DeviceMaintenanceRecord extends createMaintenanceWindowRecord(
  DeviceMaintenancePersistenceSchema,
  'deviceMaintenance',
  'deviceId',
) {
  // The partial unique index on (deviceId) WHERE disabledAt IS NULL makes a racing second enable lose with 409.
  static async open(deviceId: string, input: MaintenanceWindowInput): Promise<DeviceMaintenanceRecord> {
    const record: DeviceMaintenanceRecord = this.build({
      deviceId,
      ...openWindowData(input),
    });
    return conflictOnUniqueViolation(() => record.save(), 'Server is already in maintenance');
  }
}
