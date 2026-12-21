import { z } from 'zod';
import { DEVICE_RECORD_SCHEMA_VERSION } from './device-record.schema';

export const LIVE_OS_REPUBLISH_QUEUE = 'live-os-republish';
export const LIVE_OS_CHANGED_JOB = 'live-os-changed';
export const LIVE_OS_REPUBLISH_ALL_JOB = 'live-os-republish-all';
export const LIVE_OS_REPUBLISH_BATCH = 200;
// saves of one device model inside the hold collapse into one sweep, so a run of edits walks its devices once
export const DEVICE_MODEL_REPUBLISH_HOLD_MS = 30_000;
export const LIVE_OS_REPUBLISH_ALL_MARKER = `live-os:republish-all:v${DEVICE_RECORD_SCHEMA_VERSION}`;

export const LiveOsChangedJobSchema = z.discriminatedUnion('level', [
  z.object({
    level: z.literal('device').describe('One server or commissioning device changed its own live OS.'),
    deviceId: z.string().uuid().describe('Device whose record is republished.'),
  }),
  z.object({
    level: z.literal('zone').describe('A zone changed its live OS default.'),
    zoneId: z.string().uuid().describe('Zone whose devices without their own live OS are republished.'),
  }),
  z.object({ level: z.literal('platform').describe('The platform live OS default changed.') }),
  z.object({
    level: z.literal('device-model').describe('A device model changed a field its devices boot with.'),
    deviceModelId: z.string().uuid().describe('Device model whose devices are republished.'),
  }),
]);
export type LiveOsChangedJob = z.infer<typeof LiveOsChangedJobSchema>;

export const RecordEnvelopeSchema = z.object({
  value: z.object({ id: z.string(), is_placeholder: z.boolean() }),
});
export const PointerKeysSchema = z.array(z.string());
