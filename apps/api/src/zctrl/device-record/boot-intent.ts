import { JobType, ServerLifecycleStatus, type DeviceRole, type Prisma } from '@repo/database';
import type { BootIntent, BootIntentKind } from '@repo/hub-zctrl-protocol';
import { TERMINAL_PHASES } from '@repo/lifecycle';
import { OPEN_COMMISSION_JOB_STATUSES } from 'src/utils/settle-commission-job';

export const DEFAULT_BOOT_INTENT_TTL_HOURS = 24;
export const BOOT_INTENT_TTL_HOURS_CONFIG = 'HYDRAOS_BOOT_INTENT_TTL_HOURS';

// null: the job never boots the device from the network
export const BOOT_INTENT_KIND_BY_JOB_TYPE: Readonly<Record<JobType, BootIntentKind | null>> = {
  [JobType.Provision]: 'provision',
  [JobType.Reprovision]: 'provision',
  [JobType.Deprovision]: 'deprovision',
  [JobType.Decommission]: 'deprovision',
  [JobType.Interrupted]: 'deprovision',
  [JobType.Commission]: 'discovery',
  [JobType.InventoryCollection]: 'discovery',
  [JobType.Benchmarks]: 'discovery',
  [JobType.InferenceBenchmarks]: 'discovery',
  [JobType.Enrichment]: 'discovery',
  [JobType.GpuValidation]: 'discovery',
  [JobType.Reboot]: null,
  [JobType.PowerOn]: null,
  [JobType.PowerOff]: null,
};

export interface BootIntentInput {
  lifecycleJob: { id: string; jobType: JobType } | null;
  commissionJob: { id: string } | null;
  rescue: { deploymentId: string } | null;
}

// not_after counts from the publish: the hourly refresh moves it while the job or the rescue stays open
export function deriveBootIntent(input: BootIntentInput, nowMs: number, ttlMs: number): BootIntent | null {
  const { lifecycleJob, commissionJob, rescue } = input;
  const notAfterMs = nowMs + ttlMs;
  if (lifecycleJob !== null) {
    const kind = BOOT_INTENT_KIND_BY_JOB_TYPE[lifecycleJob.jobType];
    if (kind !== null) return intent(kind, lifecycleJob.id, notAfterMs);
  }
  if (commissionJob !== null) return intent('discovery', commissionJob.id, notAfterMs);
  if (rescue !== null) return intent('rescue', rescue.deploymentId, notAfterMs);
  return null;
}

export interface QualifyRunDevice {
  id: string;
  role: DeviceRole | null;
  lastJobId: string | null;
  server: { lifecycleStatus: ServerLifecycleStatus | null } | null;
}

interface QualifyRun {
  id: string;
  jobType: JobType;
}

// qualify opens no LifecycleJob, and its commission job settles before the provision and the wipe boot the device
const QUALIFY_RUN_BY_STATUS = new Map<ServerLifecycleStatus, (device: QualifyRunDevice) => QualifyRun | null>([
  // the provision runs on the commission boot, and dispatch compares the plan id of that session with the intent
  [ServerLifecycleStatus.PROVISIONING, (device) => ({ id: device.id, jobType: JobType.Provision })],
  [
    ServerLifecycleStatus.DEPROVISIONING,
    (device) => (device.lastJobId === null ? null : { id: device.lastJobId, jobType: JobType.Deprovision }),
  ],
]);

export function openQualifyRun(device: QualifyRunDevice): QualifyRun | null {
  const lifecycleStatus = device.server?.lifecycleStatus;
  if (device.role !== null || !lifecycleStatus) return null;
  return QUALIFY_RUN_BY_STATUS.get(lifecycleStatus)?.(device) ?? null;
}

function intent(kind: BootIntentKind, planId: string, notAfterMs: number): BootIntent {
  return { kind, plan_id: planId, not_after: new Date(notAfterMs).toISOString() };
}

const BOOT_INTENT_JOB_TYPES: readonly JobType[] = Object.values(JobType).filter(
  (jobType) => BOOT_INTENT_KIND_BY_JOB_TYPE[jobType] !== null,
);

export const OPEN_BOOT_INTENT_LIFECYCLE_JOB_WHERE = {
  phase: { notIn: [...TERMINAL_PHASES] },
  jobType: { in: [...BOOT_INTENT_JOB_TYPES] },
} satisfies Prisma.LifecycleJobWhereInput;

export const OPEN_COMMISSION_JOB_WHERE = {
  jobType: JobType.Commission,
  status: { in: OPEN_COMMISSION_JOB_STATUSES },
} satisfies Prisma.JobWhereInput;

export const OPEN_QUALIFY_RUN_DEVICE_WHERE = {
  role: null,
  server: { lifecycleStatus: { in: [...QUALIFY_RUN_BY_STATUS.keys()] } },
} satisfies Prisma.DeviceWhereInput;
