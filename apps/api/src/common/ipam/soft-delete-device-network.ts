import { Prisma } from '@repo/database';
import { softDeleteDeviceCables, softDeleteDeviceInterfaces } from '@repo/device-domain';
import { DeviceSecretActor } from 'src/device-secret/device-secret-audit.service';
import { DeviceSecretService } from 'src/device-secret/device-secret.service';

/** What dies with a device, in its tombstone transaction after the Device stamp: cables, interfaces and IPs, secrets. */
export async function softDeleteDeviceNetworkAndSecrets(
  tx: Prisma.TransactionClient,
  deviceSecretService: DeviceSecretService,
  deviceId: string,
  actor: DeviceSecretActor,
  cause: string,
  now: Date,
): Promise<void> {
  await softDeleteDeviceCables(tx, [deviceId]);
  await softDeleteDeviceInterfaces(tx, deviceId, now);
  await deviceSecretService.invalidateAll(deviceId, actor, cause, tx);
}
