import { DeviceTokenRevocationReason, type Prisma } from '@repo/database';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import type { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { ReservationRecord } from 'src/reservations/reservation.record';
import { clearDeploymentNotificationLinks } from './clear-deployment-links';

/** Ends the rental here so its DEPLOYMENT_OS tokens are revoked with it. Link clearing is best-effort. */
export async function endOpenRentalWithRevocation(
  deviceTokensService: DeviceTokensService,
  deployment: DeploymentRecord,
  args: {
    deviceId: string;
    note: string;
    notifications: Pick<NotificationPublisherService, 'clearHref'>;
    warn: (message: string) => void;
    endReservation?: boolean;
  },
): Promise<void> {
  const endReservation = args.endReservation !== false;
  const endRow = async (tx?: Prisma.TransactionClient): Promise<void> => {
    deployment.endDeployment();
    await deployment.save(tx ? { tx } : undefined);
    if (endReservation && deployment.data.reservationId) {
      await ReservationRecord.endActiveByIdUnscoped(deployment.data.reservationId, tx);
    }
  };

  if (args.deviceId) {
    await deviceTokensService.runWithDeploymentTokenRevocation(
      { deviceId: args.deviceId, reason: DeviceTokenRevocationReason.DEPLOYMENT_ENDED, note: args.note },
      (tx) => endRow(tx),
    );
  } else {
    // A job with no device cannot name the tokens to revoke; still end the row.
    args.warn(`Ending deployment ${deployment.data.id} without revoking tokens: no device id`);
    await endRow();
  }
  const id = deployment.data.id;
  if (!id) return;
  await clearDeploymentNotificationLinks(
    args.notifications,
    { id, customerId: deployment.data.customerId ?? null },
    args.warn,
  );
}
