import type { StepTransitionEvent } from '../saga-framework/notifications.service';

export interface ProcessableJob<T = unknown> {
  id: string | null;
  name: string;
  data: T;
  // bullmq stamps the producer's clock at add time
  timestamp?: number;
  // Stamped by BullmqProcessorService.process from the opened envelope; absent before processing.
  isZctrlLocal?: boolean;
  createdAtMs?: number;
  queue: { name: string; opts?: unknown };
  scripts: {
    moveToDelayed(
      jobId: string | null,
      timestamp: number,
      delayMs: number,
      token: string,
      opts: {
        fieldsToUpdate?: Record<string, unknown>;
        fetchNext: boolean;
        workerOpts: unknown;
        skipAttempt?: boolean;
      },
    ): Promise<void>;
  };
}

export type JobHandler = (job: ProcessableJob<Record<string, unknown>>, jobToken?: string) => Promise<unknown>;

export interface InboundEnvelopeOpener {
  open(job: ProcessableJob<unknown>): Promise<{ payload: unknown; createdAtMs: number; isZctrlLocal: boolean }>;
}

export interface LockWaitCache {
  get(key: string, jobId?: string): Promise<string | null>;
  set(key: string, value: string, ttl?: number, jobId?: string): Promise<unknown>;
  delete(key: string, jobId?: string): Promise<number>;
}

export interface LifecyclePlanFailure {
  failPlan(planId: string, error: string): Promise<unknown>;
  getPlan?(planId: string): Promise<unknown>;
}

export interface LifecycleNotifications {
  notifyStepTransition(event: StepTransitionEvent): Promise<void>;
}

export interface BullmqProcessorConfig {
  lockWaitWarningSeconds: number;
  lockWaitHardCapSeconds: number;
  lockLostRedelaySeconds: number;
  agentWaitHardCapSeconds: number;
  agentLossGraceSeconds?: number;
}

// zone-wide: whether every zone controller instance that held the device's agent session has seen it close
export type AgentLossReader = (
  deviceId: string,
) => Promise<{ lost: boolean; lostAtMs: number | null; peerIp: string | null }>;

export interface BullmqProcessorLogger {
  info(message: string, context?: { jobId?: string }): Promise<void>;
  warning(message: string, context?: { jobId?: string }): Promise<void>;
  error(message: string, context?: { jobId?: string }): Promise<void>;
}
