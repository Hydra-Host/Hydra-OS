import { z } from 'zod';

const MaintenanceRecordBaseSchema = z.object({
  id: z.string().describe('Unique maintenance record ID'),
  reason: z.string().describe('Internal reason for enabling maintenance'),
  message: z.string().nullable().describe('Optional customer-facing message shown during maintenance'),
  expectedEndAt: z.string().nullable().describe('ISO 8601 timestamp of the estimated maintenance end time'),
  enabledAt: z.string().describe('ISO 8601 timestamp when maintenance was enabled'),
  enabledByEmail: z.string().describe('Email address of the staff member who enabled maintenance'),
  disabledAt: z.string().nullable().describe('ISO 8601 timestamp when maintenance was disabled, null if still active'),
  disabledByEmail: z
    .string()
    .nullable()
    .describe('Email address of the staff member who disabled maintenance, null if still active'),
  createdAt: z.string().describe('ISO 8601 timestamp when the record was created'),
  updatedAt: z.string().describe('ISO 8601 timestamp when the record was last updated'),
});

export const OperatorServerMaintenanceRecordSchema = MaintenanceRecordBaseSchema.extend({
  deviceId: z.string().describe('Server this maintenance record belongs to'),
});
export type OperatorServerMaintenanceRecord = z.infer<typeof OperatorServerMaintenanceRecordSchema>;

export const OperatorZoneMaintenanceRecordSchema = MaintenanceRecordBaseSchema.extend({
  zoneId: z.string().describe('Zone this maintenance record belongs to'),
});
export type OperatorZoneMaintenanceRecord = z.infer<typeof OperatorZoneMaintenanceRecordSchema>;

export const OperatorEnableMaintenanceRequestSchema = z.object({
  reason: z
    .string()
    .min(1, 'Reason is required')
    .describe('Internal description explaining why the window is being opened'),
  message: z
    .string()
    .optional()
    .describe('Optional customer-facing message shown to users when their actions are blocked'),
  expectedEndAt: z
    .string()
    .datetime({ offset: true })
    .optional()
    .describe('Optional ISO 8601 timestamp estimating when maintenance will end'),
});
export type OperatorEnableMaintenanceRequest = z.infer<typeof OperatorEnableMaintenanceRequestSchema>;

export const OperatorUpdateMaintenanceRequestSchema = z.object({
  reason: z.string().min(1, 'Reason is required').optional().describe('Updated internal reason for maintenance'),
  expectedEndAt: z
    .string()
    .datetime({ offset: true })
    .nullable()
    .optional()
    .describe('Updated ISO 8601 timestamp for the estimated maintenance end time, or null to clear it'),
  message: z.string().nullable().optional().describe('Updated customer-facing message, or null to clear it'),
});
export type OperatorUpdateMaintenanceRequest = z.infer<typeof OperatorUpdateMaintenanceRequestSchema>;

export const OperatorServerMaintenanceStatusResponseSchema = z.object({
  active: OperatorServerMaintenanceRecordSchema.nullable().describe(
    'The active maintenance record, or null if the server has no open window',
  ),
});
export type OperatorServerMaintenanceStatusResponse = z.infer<typeof OperatorServerMaintenanceStatusResponseSchema>;

export const OperatorServerMaintenanceHistoryResponseSchema = z.object({
  records: z
    .array(OperatorServerMaintenanceRecordSchema)
    .describe('All maintenance records for this server, newest first'),
});
export type OperatorServerMaintenanceHistoryResponse = z.infer<typeof OperatorServerMaintenanceHistoryResponseSchema>;

export const OperatorZoneMaintenanceStatusResponseSchema = z.object({
  active: OperatorZoneMaintenanceRecordSchema.nullable().describe(
    'The active maintenance record, or null if the zone has no open window',
  ),
});
export type OperatorZoneMaintenanceStatusResponse = z.infer<typeof OperatorZoneMaintenanceStatusResponseSchema>;

export const OperatorZoneMaintenanceHistoryResponseSchema = z.object({
  records: z.array(OperatorZoneMaintenanceRecordSchema).describe('All maintenance records for this zone, newest first'),
});
export type OperatorZoneMaintenanceHistoryResponse = z.infer<typeof OperatorZoneMaintenanceHistoryResponseSchema>;
