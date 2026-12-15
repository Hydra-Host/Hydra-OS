import { useQueryClient } from '@tanstack/react-query';

import { tsr } from '~/lib/api';

export const notificationKeys = {
  inboxRoot: ['notifications', 'inbox'] as const,
  unreadCount: (organizationId?: string) => ['notifications', 'inbox', 'unread-count', organizationId ?? null] as const,
  bellList: (organizationId: string | undefined, page: number, search: string, unreadOnly: boolean) =>
    ['notifications', 'inbox', 'bell', organizationId ?? null, page, search, unreadOnly] as const,
  pageList: (organizationId: string | undefined, query: Record<string, unknown>) =>
    ['notifications', 'inbox', 'page', organizationId ?? null, query] as const,
  thread: (notificationId: string) => ['notifications', 'inbox', 'thread', notificationId] as const,
  preferences: ['notifications', 'preferences'] as const,
};

export function useMarkNotificationRead() {
  const queryClient = useQueryClient();
  return tsr.markNotificationRead.useMutation({
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: notificationKeys.inboxRoot });
    },
  });
}

export function useMarkAllNotificationsRead() {
  const queryClient = useQueryClient();
  return tsr.markAllNotificationsRead.useMutation({
    meta: { errorMessage: 'Failed to mark notifications as read. Please try again.' },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: notificationKeys.inboxRoot });
    },
  });
}
