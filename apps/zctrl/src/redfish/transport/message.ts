import { isRecord } from '@repo/utils';
import { z } from 'zod';

const optionalText = z.string().optional().catch(undefined);

const redfishMessageObjectSchema = z
  .object({
    MessageId: z.string().min(1),
    Message: optionalText,
    Resolution: optionalText,
    Severity: optionalText,
    MessageArgs: z.array(z.unknown()).optional().catch(undefined),
  })
  .passthrough();

export type RedfishMessage = z.infer<typeof redfishMessageObjectSchema>;

// iLO 4 spells the one required property MessageID
export const redfishMessageSchema = z.preprocess(
  (value) =>
    isRecord(value) && !('MessageId' in value) && 'MessageID' in value
      ? { ...value, MessageId: value['MessageID'] }
      : value,
  redfishMessageObjectSchema,
);

export function extendedInfoMessages(value: unknown): RedfishMessage[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const parsed = redfishMessageSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

export function bmcMessages(body: unknown): RedfishMessage[] {
  if (!isRecord(body)) return [];
  const error = body['error'];
  const nested = isRecord(error) ? extendedInfoMessages(error['@Message.ExtendedInfo']) : [];
  return [...extendedInfoMessages(body['@Message.ExtendedInfo']), ...nested];
}

export interface MessageKey {
  readonly registry: string;
  readonly key: string;
}

// iLO 4 separates the registry version from the key with a colon (Base.1.0:PropertyNotWritable)
export function messageKey(messageId: string): MessageKey {
  const segments = messageId.split(/[.:]/);
  return { registry: segments[0] ?? '', key: segments[segments.length - 1] ?? '' };
}
