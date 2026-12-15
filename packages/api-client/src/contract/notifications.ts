import { initContract } from '@ts-rest/core';
import { z } from 'zod';
import { ErrorResponseSchema } from '../schemas/index';
import {
  ListNotificationsQuerySchema,
  MarkAllNotificationsReadQuerySchema,
  MarkAllNotificationsReadResponseSchema,
  NotificationIdParamsSchema,
  NotificationListSchema,
  NotificationPreferencesSchema,
  NotificationSchema,
  NotificationThreadListSchema,
  NotificationUnreadCountQuerySchema,
  NotificationUnreadCountSchema,
} from '../schemas/notifications';
import { type RouteMetadata } from './metadata';
import { authedRoleGatedErrorResponses } from './responses';

const c = initContract();

export const notificationsRoutes = c.router({
  listNotifications: {
    method: 'GET',
    path: '/notifications',
    query: ListNotificationsQuerySchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: NotificationListSchema,
    },
    summary: 'List in-app notifications',
    description:
      'Returns one page of inbox rows for the authenticated session user, newest first, one per server-action thread (with earlierCount for superseded thread items and nullable severity/details metadata), as { data, meta } like other paginated lists (page, pageSize, sort on createdAt/title/type, search over title and body, optional unreadOnly or status/severity filters). Optional organizationId includes org-scoped rows for that org plus unscoped rows. Session auth only.',
    metadata: { visibility: 'public' } satisfies RouteMetadata,
  },

  listNotificationThread: {
    method: 'GET',
    path: '/notifications/:id/thread',
    pathParams: NotificationIdParamsSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: NotificationThreadListSchema,
      404: ErrorResponseSchema,
    },
    summary: 'List earlier updates in a notification thread',
    description:
      'Returns earlier visible notifications that share a thread with the specified notification, newest first. Returns 404 if the notification does not belong to the authenticated session user. Session auth only.',
    metadata: { visibility: 'public' } satisfies RouteMetadata,
  },

  getNotificationUnreadCount: {
    method: 'GET',
    path: '/notifications/unread-count',
    query: NotificationUnreadCountQuerySchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: NotificationUnreadCountSchema,
    },
    summary: 'Get unread notification count',
    description:
      'Returns how many unread notifications the authenticated session user has, with the same optional organization filter as the list endpoint. Session auth only.',
    metadata: { visibility: 'public' } satisfies RouteMetadata,
  },

  markNotificationRead: {
    method: 'POST',
    path: '/notifications/:id/read',
    pathParams: NotificationIdParamsSchema,
    body: z.object({}),
    responses: {
      ...authedRoleGatedErrorResponses,
      200: NotificationSchema,
      404: ErrorResponseSchema,
    },
    summary: 'Mark a notification as read',
    description:
      'Marks one notification as read for the authenticated session user. Returns 404 if the notification does not belong to the caller. Session auth only.',
    metadata: { visibility: 'public' } satisfies RouteMetadata,
  },

  markAllNotificationsRead: {
    method: 'POST',
    path: '/notifications/read-all',
    query: MarkAllNotificationsReadQuerySchema,
    body: z.object({}),
    responses: {
      ...authedRoleGatedErrorResponses,
      200: MarkAllNotificationsReadResponseSchema,
    },
    summary: 'Mark all notifications as read',
    description:
      'Marks all matching unread notifications as read for the authenticated session user, using the same optional organization filter as the list endpoint. Session auth only.',
    metadata: { visibility: 'public' } satisfies RouteMetadata,
  },

  getNotificationPreferences: {
    method: 'GET',
    path: '/notifications/preferences',
    responses: {
      ...authedRoleGatedErrorResponses,
      200: NotificationPreferencesSchema,
    },
    summary: 'Get notification delivery preferences',
    description:
      'Returns whether the authenticated session user receives in-app notifications and which emailMode applies (all, urgent_only, or off; replaces the earlier email boolean). A user who has never saved a preference receives all notifications on both channels. Session auth only.',
    metadata: { visibility: 'public' } satisfies RouteMetadata,
  },

  updateNotificationPreferences: {
    method: 'PATCH',
    path: '/notifications/preferences',
    body: NotificationPreferencesSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: NotificationPreferencesSchema,
    },
    summary: 'Update notification delivery preferences',
    description:
      'Sets whether the authenticated session user receives in-app notifications and which emailMode applies (all, urgent_only, or off; replaces the earlier email boolean). Requires the full { inApp, emailMode } payload and applies to notifications sent after the change. Session auth only.',
    metadata: { visibility: 'public' } satisfies RouteMetadata,
  },
});
