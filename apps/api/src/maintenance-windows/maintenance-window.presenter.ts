import type { OperatorServerMaintenanceRecord, OperatorZoneMaintenanceRecord } from '@repo/api-client';
import type { DeviceMaintenanceRecord } from './device-maintenance.record';
import type { ZoneMaintenanceRecord } from './zone-maintenance.record';

type UserEmails = ReadonlyMap<string, string>;

// A deleted user must not blank the audit trail, so the raw user id stands in for the email.
function emailOf(emails: UserEmails, userId: string): string {
  return emails.get(userId) ?? userId;
}

function windowFields(
  data: DeviceMaintenanceRecord['data'] | ZoneMaintenanceRecord['data'],
  emails: UserEmails,
): Omit<OperatorServerMaintenanceRecord, 'deviceId'> {
  return {
    id: data.id,
    reason: data.reason,
    message: data.message,
    expectedEndAt: data.expectedEndAt?.toISOString() ?? null,
    enabledAt: data.enabledAt.toISOString(),
    enabledByEmail: emailOf(emails, data.enabledBy),
    disabledAt: data.disabledAt?.toISOString() ?? null,
    disabledByEmail: data.disabledBy ? emailOf(emails, data.disabledBy) : null,
    createdAt: data.createdAt.toISOString(),
    updatedAt: data.updatedAt.toISOString(),
  };
}

export function presentServerWindow(
  record: DeviceMaintenanceRecord,
  emails: UserEmails,
): OperatorServerMaintenanceRecord {
  return { ...windowFields(record.data, emails), deviceId: record.data.deviceId };
}

export function presentZoneWindow(record: ZoneMaintenanceRecord, emails: UserEmails): OperatorZoneMaintenanceRecord {
  return { ...windowFields(record.data, emails), zoneId: record.data.zoneId };
}

export function userIdsOf(records: readonly (DeviceMaintenanceRecord | ZoneMaintenanceRecord)[]): string[] {
  return records.flatMap(({ data }) => (data.disabledBy ? [data.enabledBy, data.disabledBy] : [data.enabledBy]));
}
