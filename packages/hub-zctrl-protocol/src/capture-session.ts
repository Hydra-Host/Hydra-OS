import { z } from 'zod';

// a file format, not a wire message: the hub script writes it and the zone controller capture kit reads it, so its keys stay camelCase
export const captureSessionRecordSchema = z
  .object({
    version: z.literal(1),
    sessionId: z.string().uuid(),
    deviceId: z.string().uuid(),
    deviceName: z.string().min(1),
    systemSerial: z.string().nullable(),
    systemUuid: z.string().nullable(),
    operatorEmail: z.string().email(),
    organizationId: z.string().min(1),
    captureSet: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    wedgeRiskAccepted: z.boolean(),
    startedAt: z.string().datetime(),
  })
  .strict();

export type CaptureSessionRecord = z.infer<typeof captureSessionRecordSchema>;
