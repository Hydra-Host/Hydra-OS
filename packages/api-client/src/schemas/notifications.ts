import { NotificationSeverity, NotificationEmailMode as PrismaNotificationEmailMode } from '@repo/database/enums';
import { z } from 'zod';
import { BooleanQueryParamSchema } from './common';
import { createPaginatedResponseSchema, PaginationQuerySchema, type PaginatedResponse } from './pagination';
import { zodEnumFromPrisma } from './prisma-enum';

/** Server-sent event stream that pings the session user when their inbox changes. Unversioned, like
 *  /api/events/devices: it is a transport endpoint outside the ts-rest contract. */
export const NOTIFICATION_EVENTS_PATH = '/api/events/notifications';

export const NOTIFICATION_SSE_EVENT_TYPE = 'notifications.changed';

export const NotificationAlertSeveritySchema = zodEnumFromPrisma(NotificationSeverity).describe(
  'Visual urgency level for a live notification alert',
);

export const NOTIFICATION_SEVERITIES = NotificationAlertSeveritySchema.options;

export type NotificationAlertSeverity = z.infer<typeof NotificationAlertSeveritySchema>;

export const NotificationDetailSchema = z.object({
  label: z.string().describe('Short label for the metadata field'),
  value: z.string().describe('Formatted value for the metadata field'),
});

export type NotificationDetail = z.infer<typeof NotificationDetailSchema>;

export const NotificationSchema = z.object({
  id: z.string().describe('Unique identifier for the notification'),
  userId: z.string().describe('ID of the recipient user'),
  organizationId: z
    .string()
    .nullable()
    .describe('Optional organization scope; null means the notification is not org-scoped'),
  type: z.string().describe('Stable event type string (e.g. provision.approval.requested)'),
  idempotencyKey: z.string().describe('Per-user dedupe key for this notification'),
  title: z.string().describe('Short notification title shown in the inbox'),
  body: z.string().describe('Notification body text'),
  href: z.string().nullable().describe('Optional in-app path to open when the notification is clicked'),
  severity: NotificationAlertSeveritySchema.nullable().describe(
    'Urgency level when the notification is an error or warning alert, or null for routine updates',
  ),
  details: z
    .array(NotificationDetailSchema)
    .nullable()
    .describe('Optional structured key-value details attached to the notification, or null when none'),
  readAt: z.coerce.date().nullable().describe('When the notification was marked read, or null if unread'),
  createdAt: z.coerce.date().describe('When the notification was created'),
  earlierCount: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Number of earlier visible updates in the same notification thread'),
});

export type Notification = z.infer<typeof NotificationSchema>;

/** One page of inbox rows, newest first. A thread of events for one server action contributes its latest row only. */
export const NotificationListSchema = createPaginatedResponseSchema(NotificationSchema);

export type NotificationList = PaginatedResponse<Notification>;

export const NotificationThreadListSchema = z
  .array(NotificationSchema)
  .describe('Earlier visible notifications in the same thread, newest first');

export type NotificationThreadList = z.infer<typeof NotificationThreadListSchema>;

export const NotificationPingAlertSchema = NotificationSchema.pick({
  id: true,
  organizationId: true,
  type: true,
  title: true,
  body: true,
  href: true,
})
  .extend({
    severity: NotificationAlertSeveritySchema,
  })
  .describe('Summary payload of a newly created urgent notification delivered over SSE');

export type NotificationPingAlert = z.infer<typeof NotificationPingAlertSchema>;

export const NotificationSseEventSchema = z.object({
  type: z.literal(NOTIFICATION_SSE_EVENT_TYPE).describe('SSE event discriminator for inbox updates'),
  alert: NotificationPingAlertSchema.optional().describe(
    'Urgent notification summary included only when a newly created visible urgent notification arrived',
  ),
});

export type NotificationSseEvent = z.infer<typeof NotificationSseEventSchema>;

// Wire-side parse: an alert that fails NotificationPingAlertSchema still delivers the inbox refresh.
export const NotificationSseEnvelopeSchema = NotificationSseEventSchema.omit({ alert: true }).extend({
  alert: z.unknown().optional(),
});

export const ListNotificationsQuerySchema = PaginationQuerySchema.extend({
  organizationId: z
    .string()
    .optional()
    .describe('When set, return rows for this organization or with a null organizationId'),
  unreadOnly: BooleanQueryParamSchema.optional().describe('When true, returns only unread inbox notifications.'),
});

export type ListNotificationsQuery = z.infer<typeof ListNotificationsQuerySchema>;

export const NotificationUnreadCountQuerySchema = z.object({
  organizationId: z
    .string()
    .optional()
    .describe('When set, count rows for this organization or with a null organizationId'),
});

export type NotificationUnreadCountQuery = z.infer<typeof NotificationUnreadCountQuerySchema>;

export const NotificationUnreadCountSchema = z.object({
  count: z.number().int().nonnegative().describe('Number of unread notifications for the current user'),
});

export type NotificationUnreadCount = z.infer<typeof NotificationUnreadCountSchema>;

export const NotificationIdParamsSchema = z.object({
  id: z.string().describe('Notification ID'),
});

export type NotificationIdParams = z.infer<typeof NotificationIdParamsSchema>;

export const MarkAllNotificationsReadQuerySchema = z.object({
  organizationId: z
    .string()
    .optional()
    .describe('When set, mark read only rows for this organization or with a null organizationId'),
});

export type MarkAllNotificationsReadQuery = z.infer<typeof MarkAllNotificationsReadQuerySchema>;

export const MarkAllNotificationsReadResponseSchema = z.object({
  count: z.number().int().nonnegative().describe('Number of notifications marked read'),
});

export type MarkAllNotificationsReadResponse = z.infer<typeof MarkAllNotificationsReadResponseSchema>;

export const NOTIFICATION_READ_STATUSES = ['unread', 'read'] as const;

export const NotificationReadStatusSchema = z
  .enum(NOTIFICATION_READ_STATUSES)
  .describe('Read-state filter option for inbox notifications');

export type NotificationReadStatus = z.infer<typeof NotificationReadStatusSchema>;

export const NotificationEmailModeSchema = zodEnumFromPrisma(PrismaNotificationEmailMode).describe(
  'Email delivery mode: all notifications, urgent/warning alerts only, or off',
);

export const NOTIFICATION_EMAIL_MODES = NotificationEmailModeSchema.options;

export type NotificationEmailMode = z.infer<typeof NotificationEmailModeSchema>;

export const NotificationPreferencesSchema = z.object({
  inApp: z.boolean().describe('Whether notifications appear in the bell and inbox'),
  emailMode: NotificationEmailModeSchema.describe(
    'Which notifications also send an email: all, urgent/warning alerts only, or off',
  ),
});

export type NotificationPreferences = z.infer<typeof NotificationPreferencesSchema>;

/** What a user with no saved preference receives: every channel on, all emails enabled. */
export const DEFAULT_NOTIFICATION_PREFERENCES: Readonly<NotificationPreferences> = Object.freeze({
  inApp: true,
  emailMode: 'all',
});
