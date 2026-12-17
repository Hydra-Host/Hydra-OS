import { NotFoundException } from '@nestjs/common';
import { createActiveRecord } from '@repo/active-record';
import { DeviceRole } from '@repo/database';
import { z } from 'zod';

const MaintenanceServerPersistenceSchema = z.object({
  id: z.string(),
  role: z.nativeEnum(DeviceRole).nullable(),
  deletedAt: z.date().nullable(),
});

/** Lean existence view of a live server for window routes; the supplier is irrelevant to an operator-wide window. */
export class MaintenanceServerRecord extends createActiveRecord(MaintenanceServerPersistenceSchema, 'device', {
  discriminator: { role: DeviceRole.Server },
  softDeleteField: 'deletedAt',
}) {
  static async requireLiveUnscoped(deviceId: string): Promise<MaintenanceServerRecord> {
    const record: MaintenanceServerRecord | null = await this.findByIdUnscoped(deviceId);
    if (!record) throw new NotFoundException('Device not found');
    return record;
  }
}
