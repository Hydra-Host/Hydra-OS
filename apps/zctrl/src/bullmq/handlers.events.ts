import { LIVE_AGENT_SIGNALS_KEY, type LiveAgentSignals } from '@repo/hub-zctrl-protocol';
import { isRecord } from '@repo/utils';

import {
  AGENT_WAIT_STEP_NAME,
  LOCK_WAIT_STEP_NAME,
  type StepTransitionEvent,
} from '../saga-framework/notifications.service';
import { JobStatus } from '../saga-framework/state.types';

import type { HandoffDeferState } from './handlers.redelay';
import type { ProcessableJob } from './handlers.types';
import type { LockWaitState } from './lock-wait';

export function lockWaitEvent(
  job: ProcessableJob<Record<string, unknown>>,
  status: JobStatus,
  lockWait: LockWaitState,
  error: string | null = null,
): StepTransitionEvent {
  return {
    planId: String(job.data.plan_id ?? ''),
    stepName: LOCK_WAIT_STEP_NAME,
    status,
    deviceId: deviceIdFromJob(job),
    error,
    result: { lock_wait: lockWait },
    metadata: metadataFromJob(job),
  };
}

export function planEvent(
  job: ProcessableJob<Record<string, unknown>>,
  error: string,
  result?: Record<string, unknown>,
  hardwareTouched?: boolean,
): StepTransitionEvent {
  return {
    planId: String(job.data.plan_id ?? ''),
    stepName: '__plan__',
    status: JobStatus.FAILED,
    deviceId: deviceIdFromJob(job),
    error,
    ...(result === undefined ? {} : { result }),
    ...(hardwareTouched === undefined ? {} : { hardwareTouched }),
    metadata: metadataFromJob(job),
  };
}

export function deviceIdFromJob(job: ProcessableJob<Record<string, unknown>>): unknown {
  return isRecord(job.data.payload) ? (job.data.payload.device_id ?? '') : (job.data.device_id ?? '');
}

export function agentWaitEvent(
  job: ProcessableJob<Record<string, unknown>>,
  state: HandoffDeferState,
  error: string,
  agentLost?: { lost_at_ms: number; grace_seconds: number },
  signals?: LiveAgentSignals,
): StepTransitionEvent {
  return {
    planId: String(job.data.plan_id ?? ''),
    stepName: AGENT_WAIT_STEP_NAME,
    status: JobStatus.FAILED,
    deviceId: deviceIdFromJob(job),
    error,
    result: {
      agent_wait: state,
      ...(agentLost === undefined ? {} : { agent_lost: agentLost }),
      ...(signals === undefined ? {} : { [LIVE_AGENT_SIGNALS_KEY]: signals }),
    },
    metadata: metadataFromJob(job),
  };
}

function metadataFromJob(job: ProcessableJob<Record<string, unknown>>): Record<string, unknown> {
  const metadata = isRecord(job.data.metadata) ? { ...job.data.metadata } : {};
  if (!('saga_name' in metadata) && job.data.saga_name !== undefined) {
    metadata.saga_name = job.data.saga_name;
  }
  return metadata;
}
