import { Inject, Injectable, Optional } from '@nestjs/common';
import type { LiveAgentSignals } from '@repo/hub-zctrl-protocol';
import type { BootCode } from '@repo/utils';

import { ConnectionRegistry } from '@repo/agent-channel-server';
import { getBullmqConfig } from '../bullmq/bullmq.config';
import { sleep } from '../common/async/abortable';
import { getShutdownSignal, ShutdownRequested } from '../common/async/shutdown-signal';
import { getErrorMessage } from '../common/error-utils';
import { getLogger } from '../logger/logger.service';
import type { StepResultCarrier } from '../saga-framework/saga-runner.service';
import type { StepDeadline } from '../saga-framework/saga.types';
import { publishStepDeadline } from '../saga-framework/step-deadline';

export interface HydraOsLiveReadinessLogger {
  info(message: string, context?: { jobId?: string }): Promise<void>;
  error(message: string, context?: { jobId?: string }): Promise<void>;
}

const FORWARDING_LOGGER: HydraOsLiveReadinessLogger = {
  info: (msg, ctx) => getLogger().info(msg, ctx),
  error: (msg, ctx) => getLogger().error(msg, ctx),
};

export const HYDRAOS_LIVE_READINESS_LOGGER = Symbol('HydraOsLiveReadinessLogger');

export interface WaitForHydraOsLiveOptions {
  initialDelay?: number;
  diagnosticCheck?: HydraOsLiveDiagnosticCheck;
  publishDeadline?: (deadline: StepDeadline) => Promise<void>;
  // runs at the top of every poll; whatever it throws ends the wait, which is how a cancelled plan stops it
  beforePoll?: () => Promise<void>;
}

export type HydraOsLiveDiagnosticCheck = () => Promise<HydraOsLiveReadinessDiagnostic | null | undefined>;

export type LiveCauseStage = 'chain' | 'network' | 'image' | 'agent';

// the named cause of a boot that never reached the agent; the hub timeline shows the code and the stage
export interface LiveCause {
  code: BootCode;
  stage: LiveCauseStage | null;
  detail: string;
}

export function formatLiveCause(cause: LiveCause): string {
  const stage = cause.stage === null ? '' : ` (${cause.stage})`;
  return `${cause.code}${stage}: ${cause.detail}`;
}

export class HydraOsLiveNotReadyError extends Error implements StepResultCarrier {
  readonly stepResult: { os_ready: false; reason: LiveCause | null; live_agent_signals?: LiveAgentSignals };

  constructor(
    message: string,
    readonly cause: LiveCause | null,
    signals?: LiveAgentSignals,
  ) {
    super(message);
    this.name = 'HydraOsLiveNotReadyError';
    this.stepResult = {
      os_ready: false,
      reason: cause,
      ...(signals === undefined ? {} : { live_agent_signals: signals }),
    };
  }

  withAgentSignals(signals: LiveAgentSignals): HydraOsLiveNotReadyError {
    return new HydraOsLiveNotReadyError(this.message, this.cause, signals);
  }
}

export function hydraOsLiveNotReady(cause: LiveCause | null): HydraOsLiveNotReadyError {
  const suffix = cause === null ? '' : `: ${formatLiveCause(cause)}`;
  return new HydraOsLiveNotReadyError(`Hydra OS Live did not become ready${suffix}`, cause);
}

const POLL_INTERVAL_S = 5;
const LOG_INTERVAL_S = 30;
// Above measured slow-normal GPU boots (~400s) so the early warning only fires on genuinely abnormal waits.
const LONGER_THAN_EXPECTED_SECONDS = 600;
const DIAGNOSTIC_INTERVAL_S = 30;
const DIAGNOSTIC_FAILURES_TO_FAIL = 2;

function monotonicSec(): number {
  return performance.now() / 1000;
}

function sleepSec(seconds: number, signal?: AbortSignal): Promise<void> {
  return sleep(seconds * 1000, signal);
}

export interface HydraOsLiveReadinessTiming {
  initialDelaySeconds: number;
  maxWaitSeconds: number;
  now?: () => number;
  // wall clock for the published deadline; `now` is monotonic and only measures the wait
  wallClockNow?: () => number;
  sleep?: (seconds: number, signal?: AbortSignal) => Promise<void>;
  pollIntervalSeconds?: number;
  logIntervalSeconds?: number;
  longerThanExpectedSeconds?: number;
  diagnosticIntervalSeconds?: number;
  diagnosticFailuresToFail?: number;
}

export interface HydraOsLiveReadinessDiagnostic {
  ok: boolean;
  reason?: LiveCause;
  inconclusive?: boolean;
}

export class HydraOsLiveReadinessService {
  private readonly now: () => number;
  private readonly wallClockNow: () => number;
  private readonly sleep: (seconds: number, signal?: AbortSignal) => Promise<void>;
  private readonly initialDelaySeconds: number;
  private readonly maxWaitSeconds: number;
  private readonly pollIntervalSeconds: number;
  private readonly logIntervalSeconds: number;
  private readonly longerThanExpectedSeconds: number;
  private readonly diagnosticIntervalSeconds: number;
  private readonly diagnosticFailuresToFail: number;

  constructor(
    private readonly jobId: string,
    private readonly registry: ConnectionRegistry,
    private readonly logger: HydraOsLiveReadinessLogger,
    timing: HydraOsLiveReadinessTiming,
    private readonly shutdownSignal: () => AbortSignal | undefined = getShutdownSignal,
  ) {
    this.now = timing.now ?? monotonicSec;
    this.wallClockNow = timing.wallClockNow ?? Date.now;
    this.sleep = timing.sleep ?? sleepSec;
    this.initialDelaySeconds = timing.initialDelaySeconds;
    this.maxWaitSeconds = timing.maxWaitSeconds;
    this.pollIntervalSeconds = timing.pollIntervalSeconds ?? POLL_INTERVAL_S;
    this.logIntervalSeconds = timing.logIntervalSeconds ?? LOG_INTERVAL_S;
    this.longerThanExpectedSeconds = timing.longerThanExpectedSeconds ?? LONGER_THAN_EXPECTED_SECONDS;
    this.diagnosticIntervalSeconds = timing.diagnosticIntervalSeconds ?? DIAGNOSTIC_INTERVAL_S;
    this.diagnosticFailuresToFail = timing.diagnosticFailuresToFail ?? DIAGNOSTIC_FAILURES_TO_FAIL;
  }

  async waitForHydraOsLive(deviceId: string, opts: WaitForHydraOsLiveOptions = {}): Promise<boolean> {
    const initialDelay = opts.initialDelay ?? this.initialDelaySeconds;
    const signal = this.shutdownSignal();
    this.throwIfShuttingDown(deviceId, signal);

    await this.logger.info(`Waiting for Hydra OS Live on device ${deviceId}`, {
      jobId: this.jobId,
    });

    await this.publishDeadline(deviceId, initialDelay, opts.publishDeadline);

    if (initialDelay > 0) {
      await this.logger.info(`Waiting ${initialDelay}s for machine to boot before first check`, { jobId: this.jobId });
      await this.waitOrAbort(initialDelay, deviceId, signal);
    }

    const start = this.now();
    let lastLog = start;
    let lastDiagnostic = start - this.diagnosticIntervalSeconds;
    let consecutiveDiagnosticFailures = 0;
    let loggedLongerThanExpected = false;

    while (this.now() - start < this.maxWaitSeconds) {
      await opts.beforePoll?.();
      if (this.registry.isConnected(String(deviceId))) {
        const elapsed = Math.trunc(this.now() - start);
        await this.logger.info(`Hydra OS Live agent connected for device ${deviceId} (${elapsed}s elapsed)`, {
          jobId: this.jobId,
        });
        return true;
      }

      const now = this.now();
      const elapsed = now - start;
      if (!loggedLongerThanExpected && elapsed >= this.longerThanExpectedSeconds) {
        loggedLongerThanExpected = true;
        await this.logger.info(
          `Hydra OS Live readiness longer than expected for device ${deviceId}: waiting_for=agent_registration elapsed=${Math.trunc(
            elapsed,
          )}s expected=${this.longerThanExpectedSeconds}s cap=${this.maxWaitSeconds}s`,
          { jobId: this.jobId },
        );
      }

      if (now - lastLog >= this.logIntervalSeconds) {
        await this.logger.info(
          `Still waiting for agent connection for device ${deviceId} (${Math.trunc(elapsed)}s elapsed)`,
          {
            jobId: this.jobId,
          },
        );
        lastLog = now;
      }

      if (opts.diagnosticCheck !== undefined && now - lastDiagnostic >= this.diagnosticIntervalSeconds) {
        lastDiagnostic = now;
        const diagnostic = await opts.diagnosticCheck();
        if (diagnostic?.ok === true) {
          consecutiveDiagnosticFailures = 0;
        } else if (diagnostic?.ok === false && !diagnostic.inconclusive) {
          consecutiveDiagnosticFailures += 1;
          const reason =
            diagnostic.reason === undefined ? 'diagnostic check failed' : formatLiveCause(diagnostic.reason);
          await this.logger.info(
            `Hydra OS Live readiness diagnostic failed for device ${deviceId} (${consecutiveDiagnosticFailures}/${this.diagnosticFailuresToFail}): ${reason}`,
            { jobId: this.jobId },
          );
          if (consecutiveDiagnosticFailures >= this.diagnosticFailuresToFail) {
            throw new HydraOsLiveNotReadyError(
              `Hydra OS Live readiness failed early for device ${deviceId}: ${reason}`,
              diagnostic.reason ?? null,
            );
          }
        } else {
          const reason = diagnostic?.reason === undefined ? 'no result' : formatLiveCause(diagnostic.reason);
          await this.logger.info(`Hydra OS Live readiness diagnostic inconclusive for device ${deviceId}: ${reason}`, {
            jobId: this.jobId,
          });
        }
      }

      await this.waitOrAbort(this.pollIntervalSeconds, deviceId, signal);
    }

    const elapsed = Math.trunc(this.now() - start);
    await this.logger.error(`Hydra OS Live agent did not connect for device ${deviceId} after ${elapsed}s`, {
      jobId: this.jobId,
    });
    return false;
  }

  // the budget covers the boot delay and the poll cap; a failed publish is logged and never ends the wait
  private async publishDeadline(
    deviceId: string,
    initialDelay: number,
    publish: WaitForHydraOsLiveOptions['publishDeadline'],
  ): Promise<void> {
    const budgetMs = Math.round((initialDelay + this.maxWaitSeconds) * 1000);
    await publishStepDeadline(publish, budgetMs, this.wallClockNow, (error) =>
      this.logger.error(
        `Hydra OS Live readiness deadline publish failed for device ${deviceId}: ${getErrorMessage(error)}`,
        { jobId: this.jobId },
      ),
    );
  }

  private async waitOrAbort(seconds: number, deviceId: string, signal: AbortSignal | undefined): Promise<void> {
    await this.sleep(seconds, signal);
    this.throwIfShuttingDown(deviceId, signal);
  }

  private throwIfShuttingDown(deviceId: string, signal: AbortSignal | undefined): void {
    if (signal?.aborted !== true) return;
    throw new ShutdownRequested(
      `Hydra OS Live readiness wait for device ${deviceId} aborted: zone controller shutting down`,
    );
  }
}

@Injectable()
export class HydraOsLiveReadinessServiceFactory {
  private readonly logger: HydraOsLiveReadinessLogger;

  constructor(
    private readonly registry: ConnectionRegistry,
    @Optional() @Inject(HYDRAOS_LIVE_READINESS_LOGGER) logger?: HydraOsLiveReadinessLogger,
  ) {
    this.logger = logger ?? FORWARDING_LOGGER;
  }

  async create(jobId: string, timing: Partial<HydraOsLiveReadinessTiming> = {}): Promise<HydraOsLiveReadinessService> {
    const config = getBullmqConfig();
    return new HydraOsLiveReadinessService(jobId, this.registry, this.logger, {
      ...timing,
      initialDelaySeconds: timing.initialDelaySeconds ?? config.hydraOsLiveInitialDelaySeconds,
      maxWaitSeconds: timing.maxWaitSeconds ?? config.hydraOsLiveWaitSeconds,
    });
  }
}
