import { NotificationDetailSchema, type NotificationDetail } from '@repo/api-client';
import type { Prisma } from '@repo/database';
import { z } from 'zod';

export const StoredNotificationDetailsSchema = z.array(NotificationDetailSchema);

export function parseStoredNotificationDetails(raw: Prisma.JsonValue | null | undefined): NotificationDetail[] | null {
  if (raw === null || raw === undefined) return null;
  const parsed = StoredNotificationDetailsSchema.safeParse(raw);
  return parsed.success && parsed.data.length > 0 ? parsed.data : null;
}
