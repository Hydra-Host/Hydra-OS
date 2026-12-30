import { JobType, LifecycleJobPhase } from '@repo/database';
import { LifecycleJobRecord } from '@repo/lifecycle';

// SCHEDULED is left out: an eviction that waits for its notice has not touched the server yet.
const IN_FLIGHT_PHASES: LifecycleJobPhase[] = [
  LifecycleJobPhase.REQUESTED,
  LifecycleJobPhase.AUTHORIZING,
  LifecycleJobPhase.DISPATCHED,
  LifecycleJobPhase.RUNNING,
];

// Reads jobs, not live sagas: the zone controller reports a result while the saga that sent it is still live.
export async function hasDeprovisionInFlight(deviceId: string): Promise<boolean> {
  const job: LifecycleJobRecord | null = await LifecycleJobRecord.findOneUnscoped({
    where: { deviceId, jobType: JobType.Deprovision, phase: { in: IN_FLIGHT_PHASES } },
  });
  return job !== null;
}
