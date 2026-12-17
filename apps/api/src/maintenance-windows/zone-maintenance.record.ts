import { ConflictException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { runSerializable } from '@repo/device-domain';
import { z } from 'zod';
import { createMaintenanceWindowRecord } from './maintenance-window.record';
import { maintenanceWindowFields, openWindowData, type MaintenanceWindowInput } from './maintenance-window.shared';

const ZoneMaintenancePersistenceSchema = z.object({ ...maintenanceWindowFields, zoneId: z.string() });

const ALREADY_OPEN = 'Zone is already in maintenance';

export class ZoneMaintenanceRecord extends createMaintenanceWindowRecord(
  ZoneMaintenancePersistenceSchema,
  'zoneMaintenance',
  'zoneId',
) {
  // No unique index backs one open window per zone, so the check and insert share a serializable transaction.
  static open(zoneId: string, input: MaintenanceWindowInput): Promise<ZoneMaintenanceRecord> {
    return runSerializable(
      ActiveRecordRegistry.client,
      async (tx) => {
        const existing = await this.findOneUnscoped({ where: { zoneId, disabledAt: null } }, { tx });
        if (existing) throw new ConflictException(ALREADY_OPEN);
        const record: ZoneMaintenanceRecord = this.build({
          zoneId,
          ...openWindowData(input),
        });
        return record.save({ tx });
      },
      () => new ConflictException(ALREADY_OPEN),
    );
  }
}
