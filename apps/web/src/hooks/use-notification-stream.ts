import { NOTIFICATION_EVENTS_PATH, NotificationPingAlertSchema, NotificationSseEnvelopeSchema } from '@repo/api-client';
import { safeInternalPath } from '@repo/ui/lib/nav';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';
import { toast } from 'sonner';

import { notificationKeys, useMarkNotificationRead } from '~/lib/notifications';

export const MAX_SEEN_ALERT_IDS = 200;

export function useNotificationStream({
  organizationId,
  onInboxChanged,
}: {
  organizationId?: string;
  onInboxChanged?: () => void;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const markRead = useMarkNotificationRead();

  const orgIdRef = useRef(organizationId);
  orgIdRef.current = organizationId;
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const markReadRef = useRef(markRead.mutate);
  markReadRef.current = markRead.mutate;
  const onInboxChangedRef = useRef(onInboxChanged);
  onInboxChangedRef.current = onInboxChanged;
  const seenAlertIdsRef = useRef(new Set<string>());

  useEffect(() => {
    const source = new EventSource(NOTIFICATION_EVENTS_PATH);
    source.onmessage = (event) => {
      let raw: unknown;
      try {
        raw = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const envelope = NotificationSseEnvelopeSchema.safeParse(raw);
      if (!envelope.success) return;

      onInboxChangedRef.current?.();
      void queryClient.invalidateQueries({ queryKey: notificationKeys.inboxRoot });

      if (envelope.data.alert === undefined) return;
      const alertResult = NotificationPingAlertSchema.safeParse(envelope.data.alert);
      if (!alertResult.success) return;
      const alert = alertResult.data;
      if (alert.organizationId !== null && alert.organizationId !== orgIdRef.current) return;
      const seen = seenAlertIdsRef.current;
      if (seen.has(alert.id)) return;
      if (seen.size >= MAX_SEEN_ALERT_IDS) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      seen.add(alert.id);

      const safeHref = alert.href ? safeInternalPath(alert.href) : undefined;
      const toastOptions = {
        id: alert.id,
        description: alert.body,
        ...(safeHref
          ? {
              action: {
                label: 'Open',
                onClick: () => {
                  markReadRef.current({ params: { id: alert.id }, body: {} });
                  void navigateRef.current({ to: safeHref });
                },
              },
            }
          : {}),
      };

      switch (alert.severity) {
        case 'warning':
          toast.warning(alert.title, toastOptions);
          break;
        case 'error':
          toast.error(alert.title, toastOptions);
          break;
        default: {
          const _exhaustive: never = alert.severity;
          return _exhaustive;
        }
      }
    };
    return () => source.close();
  }, [queryClient]);
}
