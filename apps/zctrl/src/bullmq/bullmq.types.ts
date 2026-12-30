import { UnrecoverableError } from 'bullmq';

import { FRESHNESS_WINDOW_MS } from '../zone-crypto/sealed-envelope.types';

export const JOB_NAME = {
  SAGA_RUN: 'saga.run',
  COLLECTION_RUN: 'collection.run',
} as const;

export type JobName = (typeof JOB_NAME)[keyof typeof JOB_NAME];

export { RESULT_JOB_NAME, type ResultJobName } from '@repo/hub-zctrl-protocol';

export const LOCKLESS_SAGAS: ReadonlySet<string> = new Set([
  'agent_revoke',
  'device_health_check',
  'heartbeat',
  'power_status',
  'inventory_collection',
  'secret_reveal',
]);

// the device slot carries the plan id (it is what the device: lock keys on), so no device exists to collect afterwards
export const DEVICELESS_SAGAS: ReadonlySet<string> = new Set(['enrich_via_pxe']);

// the hub mints a fresh random plan id per job, so no earlier run can have left work results to purge
export const FRESH_PLAN_ID_SAGAS: ReadonlySet<string> = new Set(['agent_revoke', 'secret_reveal']);

export const AGENT_HANDOFF_REDELAY_SECONDS = 5.0;
export const AGENT_WAIT_REDELAY_SLACK_SECONDS = 60;
export const HANDOFF_REDELAY_ESCALATION: ReadonlyArray<{ maxElapsedSeconds: number; delaySeconds: number }> = [
  { maxElapsedSeconds: 60, delaySeconds: AGENT_HANDOFF_REDELAY_SECONDS },
  { maxElapsedSeconds: 600, delaySeconds: 60 },
  {
    maxElapsedSeconds: Number.POSITIVE_INFINITY,
    delaySeconds: (FRESHNESS_WINDOW_MS / 1_000 - AGENT_WAIT_REDELAY_SLACK_SECONDS) / 2,
  },
];
export const HANDOFF_DEFER_REDIS_KEY_PREFIX = 'handoff-defer';
export const LOCK_RENEW_MAX_TRANSIENT_FAILURES = 2;
export const LOCK_RENEW_REDIS_COMMAND_ATTEMPTS = 2;
export const LOCK_RENEW_SAFETY_MARGIN_SECONDS = 1;
export const LOCK_LOST_REDELAY_SECONDS = 90;
export const LOCK_WAIT_HARD_CAP_SECONDS = 240;
export const LOCK_WAIT_REDIS_KEY_PREFIX = 'lockwait';
export const LOCK_WAIT_REDIS_TTL_DEFAULT_SECONDS = 3_600;
export const LOCK_WAIT_REDIS_TTL_BUFFER_SECONDS = 300;
export const LOCK_WAIT_NOTIFY_INTERVALS_SECONDS = [60, 300, 1_800] as const;

export const MAX_COLLECTOR_PAYLOAD_BYTES = 5 * 1024 * 1024;

export const EPHEMERAL_SAGAS: ReadonlySet<string> = new Set(['device_health_check', 'inventory_collection']);

export class PlaintextAfterActivationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlaintextAfterActivationError';
  }
}

export class ZoneCryptoNotLoadedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZoneCryptoNotLoadedError';
  }
}

export class DeviceLockWaitExceeded extends UnrecoverableError {
  constructor(
    readonly lockKey: string,
    readonly elapsed: number,
    readonly attempts: number,
  ) {
    super(`${lockKey} lock wait exceeded after ${elapsed.toFixed(0)}s (${attempts} attempts)`);
    this.name = 'DeviceLockWaitExceeded';
  }
}

export class ZctrlLocalPlanMissing extends UnrecoverableError {
  constructor(
    readonly planId: string,
    readonly sagaName: string,
  ) {
    super(`zone-controller-local pickup for saga '${sagaName}' found no persisted plan ${planId}`);
    this.name = 'ZctrlLocalPlanMissing';
  }
}

// Terminal here: a retry cannot register the saga, and every zone controller of a zone must run the same
// plugins.
export class UnknownSagaWorkflow extends UnrecoverableError {
  constructor(readonly sagaName: string) {
    super(`Unknown saga workflow: ${sagaName}`);
    this.name = 'UnknownSagaWorkflow';
  }
}

// terminal before any plan step runs: a retry parses the same payload against the same schema
export class SagaPayloadInvalid extends UnrecoverableError {
  constructor(
    readonly sagaName: string,
    detail: string,
  ) {
    super(`Invalid payload for saga '${sagaName}': ${detail}`);
    this.name = 'SagaPayloadInvalid';
  }
}

export class EnvelopeDeferralBudgetExceeded extends UnrecoverableError {
  constructor(message: string) {
    super(message);
    this.name = 'EnvelopeDeferralBudgetExceeded';
  }
}

export class JobNotAllowedOnQueueError extends UnrecoverableError {
  constructor(message: string) {
    super(message);
    this.name = 'JobNotAllowedOnQueueError';
  }
}

export class AgentWaitExceeded extends UnrecoverableError {
  constructor(
    readonly deviceId: string,
    readonly elapsed: number,
    readonly attempts: number,
  ) {
    super(`no agent session for device ${deviceId} after ${elapsed.toFixed(0)}s (${attempts} handoff attempts)`);
    this.name = 'AgentWaitExceeded';
  }
}

export class AgentLost extends UnrecoverableError {
  constructor(
    readonly deviceId: string,
    readonly lostAtMs: number,
    readonly graceSeconds: number,
  ) {
    super(
      `the agent session for device ${deviceId} closed at ${new Date(lostAtMs).toISOString()} and did not reopen within ${graceSeconds}s`,
    );
    this.name = 'AgentLost';
  }
}

export interface SagaJobData {
  plan_id: string;
  saga_name: string;
  payload: Record<string, unknown>;
  device_id?: string;
}

export interface CollectionJobData {
  device_id: string;
  plan_id?: string;
  job_id?: string;
  saga_name?: string;
}
