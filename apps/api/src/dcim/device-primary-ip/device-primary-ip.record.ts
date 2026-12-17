import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, conflictOnUniqueViolation, createActiveRecord } from '@repo/active-record';
import type { DevicePrimaryIps, SetDevicePrimaryIpsRequest } from '@repo/api-client';
import {
  devicePrimaryIps,
  devicePrimaryIpsInclude,
  DevicePrimaryIpsRowSchema,
  PRIMARY_IP_TAKEN,
  primaryIpsError,
} from '@repo/device-domain';
import { z } from 'zod';

const DevicePrimaryIpsPersistenceSchema = DevicePrimaryIpsRowSchema.extend({
  id: z.string(),
  supplierId: z.string().nullable(),
  deletedAt: z.date().nullable(),
  primaryIp4Id: z.string().nullable(),
  primaryIp6Id: z.string().nullable(),
  oobIpId: z.string().nullable(),
});

export class DevicePrimaryIpRecord extends createActiveRecord(DevicePrimaryIpsPersistenceSchema, 'device', {
  tenantField: 'supplierId',
  softDeleteField: 'deletedAt',
  include: devicePrimaryIpsInclude,
  actions: { read: 'device:read', update: 'device:update' },
}) {
  static async findByDeviceIdOrThrow(deviceId: string): Promise<DevicePrimaryIpRecord> {
    this.requireAction('read');
    const record: DevicePrimaryIpRecord | null = await this.findById(deviceId);
    if (!record) throw new NotFoundException('Device not found');
    return record;
  }

  static async setForDevice(deviceId: string, input: SetDevicePrimaryIpsRequest): Promise<DevicePrimaryIpRecord> {
    this.requireAction('update');
    const [record, error] = await Promise.all([
      this.findByDeviceIdOrThrow(deviceId),
      primaryIpsError(ActiveRecordRegistry.client, deviceId, input),
    ]);
    if (error) throw new BadRequestException(error);
    record.set(input);
    await conflictOnUniqueViolation(() => record.save(), PRIMARY_IP_TAKEN);
    return record;
  }

  get primaryIps(): DevicePrimaryIps {
    return devicePrimaryIps(this.data);
  }
}
