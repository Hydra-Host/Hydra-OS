import type { JobsOptions } from 'bullmq';
import { z } from 'zod';

export const NOTIFICATION_EMAIL_QUEUE = 'notification-email';
export const SEND_NOTIFICATION_EMAIL_JOB = 'send-notification-email';

export const DEFAULT_NOTIFICATION_EMAIL_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 2_000 },
};

export const NotificationEmailJobSchema = z.object({
  notificationId: z.string().min(1),
});

export type NotificationEmailJobInput = z.input<typeof NotificationEmailJobSchema>;
