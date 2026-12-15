import { ForbiddenException } from '@nestjs/common';
import type { Notification, NotificationAlertSeverity, NotificationEmailMode } from '@repo/api-client';
import { Prisma } from '@repo/database';
import { isSessionIdentity } from 'src/auth/identity-context';
import type { ContextService } from 'src/common/context/context.service';

import { parseStoredNotificationDetails } from './notification-details';

export function requireSessionUserId(contextService: ContextService): string {
  if (!isSessionIdentity(contextService.identity)) {
    throw new ForbiddenException('Notifications require an interactive session');
  }
  return contextService.userId;
}

// ts-rest does not strip responses; project to NotificationSchema so visible and emailSentAt stay server-side.
export const NOTIFICATION_SELECT = {
  id: true,
  userId: true,
  organizationId: true,
  type: true,
  idempotencyKey: true,
  title: true,
  body: true,
  href: true,
  severity: true,
  details: true,
  readAt: true,
  createdAt: true,
} satisfies Prisma.NotificationSelect;

export type SelectedNotificationRow = Prisma.NotificationGetPayload<{ select: typeof NOTIFICATION_SELECT }>;

export const PREFERENCE_READ_SELECT = {
  inApp: true,
  email: true,
  emailMode: true,
} satisfies Prisma.NotificationPreferenceSelect;

export const PREFERENCE_WRITE_SELECT = {
  inApp: true,
  emailMode: true,
} satisfies Prisma.NotificationPreferenceSelect;

// An old image writing during a rolling deploy or revert updates only `email`, so reconcile disagreements on read.
export function resolveEmailMode(row: { email: boolean; emailMode: NotificationEmailMode }): NotificationEmailMode {
  if (row.email === false) return 'off';
  if (row.email === true && row.emailMode === 'off') return 'all';
  return row.emailMode;
}

export function toNotification(row: SelectedNotificationRow): Notification {
  return {
    ...row,
    severity: row.severity ?? null,
    details: parseStoredNotificationDetails(row.details),
  };
}

export function allowsEmail(
  mode: NotificationEmailMode,
  alertSeverity: NotificationAlertSeverity | undefined,
): boolean {
  switch (mode) {
    case 'all':
      return true;
    case 'urgent_only':
      return Boolean(alertSeverity);
    case 'off':
      return false;
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }
}
