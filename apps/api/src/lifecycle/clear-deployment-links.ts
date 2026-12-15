import { getErrorMessage } from 'src/common/error-utils';
import type { NotificationPublisherService } from 'src/notifications/notification-publisher.service';

export async function clearDeploymentNotificationLinks(
  notifications: Pick<NotificationPublisherService, 'clearHref'>,
  deployment: { id: string; customerId: string | null },
  warn: (message: string) => void,
): Promise<void> {
  if (!deployment.customerId) return;
  try {
    await notifications.clearHref(deployment.customerId, `/deployments/${deployment.id}`);
  } catch (error) {
    warn(`Failed to clear deployment notification links for ${deployment.id}: ${getErrorMessage(error)}`);
  }
}
