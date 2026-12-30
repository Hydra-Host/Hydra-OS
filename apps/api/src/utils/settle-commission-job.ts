import { JobStatus, JobType } from '@repo/database';

export const OPEN_JOB_STATUSES: JobStatus[] = [JobStatus.Pending, JobStatus.InProgress];
export const OPEN_COMMISSION_JOB_STATUSES: JobStatus[] = OPEN_JOB_STATUSES;

/** Prisma client or interactive transaction client with job.updateMany. */
export type SettleCommissionJobClient = {
  job: {
    updateMany: (args: {
      where: {
        id: string;
        jobType: JobType | { in: JobType[] };
        status?: { in: JobStatus[] };
      };
      data: {
        status: JobStatus;
        lastCompletedStep?: string | null;
        error?: string | null;
      };
    }) => Promise<{ count: number }>;
  };
};

export type SettleCommissionJobExtras = {
  lastCompletedStep?: string;
  error?: string | null;
};

const DISPATCHED_JOB_TYPES: JobType[] = [JobType.Reboot, JobType.Provision];

async function settleOpenJob(
  client: SettleCommissionJobClient,
  jobId: string,
  jobType: JobType | { in: JobType[] },
  status: JobStatus,
  extras: SettleCommissionJobExtras,
): Promise<{ count: number }> {
  return client.job.updateMany({
    where: { id: jobId, jobType, status: { in: OPEN_COMMISSION_JOB_STATUSES } },
    data: {
      status,
      ...(extras.lastCompletedStep !== undefined ? { lastCompletedStep: extras.lastCompletedStep } : {}),
      ...(extras.error !== undefined ? { error: extras.error } : {}),
    },
  });
}

/** Flip a still-open Commission Job. `jobId` is Job.id; for commission sagas Job.id == Device.id == saga plan_id. */
export async function settleCommissionJob(
  client: SettleCommissionJobClient,
  jobId: string,
  status: JobStatus,
  extras: SettleCommissionJobExtras = {},
): Promise<{ count: number }> {
  return settleOpenJob(client, jobId, JobType.Commission, status, extras);
}

/** Flip a still-open Reboot or Provision Job that the hub dispatched to a zone controller. */
export async function settleDispatchedJob(
  client: SettleCommissionJobClient,
  jobId: string,
  status: JobStatus,
  error?: string | null,
): Promise<{ count: number }> {
  return settleOpenJob(client, jobId, { in: DISPATCHED_JOB_TYPES }, status, { error });
}

/** Reopen a Commission Job so a retry of the same device/plan id can settle again. */
export async function resetCommissionJob(client: SettleCommissionJobClient, jobId: string): Promise<{ count: number }> {
  return client.job.updateMany({
    where: { id: jobId, jobType: JobType.Commission },
    data: { status: JobStatus.Pending, error: null, lastCompletedStep: null },
  });
}
