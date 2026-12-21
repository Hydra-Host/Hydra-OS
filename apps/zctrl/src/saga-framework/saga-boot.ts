import { z } from 'zod';

import { AgentNotConnected, type ConnectionRegistry } from '@repo/agent-channel-server';
import { HYDRAOS_LIVE_CHECK_STEP } from '@repo/utils';

import { NonRetryableSagaError } from './saga-runner.service';
import type { SagaContext } from './saga.types';

export type ResultTrustMode = 'observe' | 'enforce';

export const RESULT_TRUST_MODE_ENV = 'HYDRAOS_RESULT_TRUST_MODE';

function normalizedSetting(env: NodeJS.ProcessEnv): string {
  return (env[RESULT_TRUST_MODE_ENV] ?? '').trim().toLowerCase();
}

export function resolveResultTrustMode(env: NodeJS.ProcessEnv = process.env): ResultTrustMode {
  return normalizedSetting(env) === 'enforce' ? 'enforce' : 'observe';
}

export function describeResultTrustMode(env: NodeJS.ProcessEnv = process.env): {
  info: string;
  warning: string | null;
} {
  const raw = env[RESULT_TRUST_MODE_ENV];
  const normalized = normalizedSetting(env);
  const known = normalized === '' || normalized === 'observe' || normalized === 'enforce';
  return {
    info: `result trust mode: ${resolveResultTrustMode(env)}`,
    warning: known ? null : `${RESULT_TRUST_MODE_ENV} has the unknown value ${String(raw)}, using observe`,
  };
}

export interface SessionBoot {
  bootId: string | null;
  planId: string | null;
  connectedAt: number;
}

export interface SessionBootReader {
  read(deviceId: string): SessionBoot | null;
  readAll(deviceId: string): Promise<SessionBoot[]>;
}

function toSessionBoot(handle: { bootId: string | null; planId: string | null; connectedAt: number }): SessionBoot {
  return { bootId: handle.bootId, planId: handle.planId, connectedAt: handle.connectedAt };
}

export function registrySessionBootReader(
  registry: Pick<ConnectionRegistry, 'get' | 'snapshotSessionHandles'>,
): SessionBootReader {
  return {
    read(deviceId) {
      const handle = registry.get(deviceId);
      return handle === null ? null : toSessionBoot(handle);
    },
    async readAll(deviceId) {
      const handles = await registry.snapshotSessionHandles();
      return handles.filter((h) => h.deviceId === deviceId && !h.cancelled.isSet()).map(toSessionBoot);
    },
  };
}

export type BootRefusal = 'no_session' | 'no_boot_id' | 'plan_mismatch' | 'boot_changed';

export function checkBootAtDispatch(session: SessionBoot | null, planId: string): BootRefusal | null {
  if (session === null) return 'no_session';
  if (session.bootId === null) return 'no_boot_id';
  if (session.planId !== planId) return 'plan_mismatch';
  return null;
}

export function checkBootAtResult(
  session: SessionBoot | null,
  live: readonly SessionBoot[],
  pinnedBootId: string | null,
): BootRefusal | null {
  if (pinnedBootId === null) return null;
  if (session === null || session.bootId !== pinnedBootId) return 'boot_changed';
  if (live.some((s) => s.bootId !== pinnedBootId)) return 'boot_changed';
  return null;
}

export interface SagaBootPin {
  bootId: string | null;
}

export type BootGuardContext = Pick<SagaContext, 'planId' | 'deviceId' | 'stepName' | 'jobId' | 'stepResults'>;

export interface BootGuardLogger {
  warning(message: string, context?: { jobId?: string }): Promise<void>;
}

const liveCheckResultSchema = z.object({ session_of_other_plan: z.boolean().optional() });

function liveCheckSawOtherPlan(ctx: BootGuardContext): boolean {
  const parsed = liveCheckResultSchema.safeParse(ctx.stepResults[HYDRAOS_LIVE_CHECK_STEP]);
  return parsed.success && parsed.data.session_of_other_plan === true;
}

export class SagaBootGuard {
  constructor(
    private readonly reader: SessionBootReader,
    readonly mode: ResultTrustMode,
    private readonly logger: BootGuardLogger,
  ) {}

  async begin(ctx: BootGuardContext): Promise<SagaBootPin> {
    const deviceId = String(ctx.deviceId);
    const session = this.reader.read(deviceId);
    const reason = checkBootAtDispatch(session, ctx.planId);
    if (reason === 'no_session') {
      throw new AgentNotConnected(deviceId);
    }
    if (reason !== null && !(this.mode === 'observe' && reason === 'plan_mismatch' && liveCheckSawOtherPlan(ctx))) {
      await this.refuse(ctx, reason);
    }
    return { bootId: session?.bootId ?? null };
  }

  async confirm(ctx: BootGuardContext, pin: SagaBootPin): Promise<void> {
    const deviceId = String(ctx.deviceId);
    const reason = checkBootAtResult(this.reader.read(deviceId), await this.reader.readAll(deviceId), pin.bootId);
    if (reason !== null) await this.refuse(ctx, reason);
  }

  async refuse(ctx: BootGuardContext, reason: string): Promise<void> {
    if (this.mode === 'enforce') {
      throw new NonRetryableSagaError(`result trust: ${reason}`);
    }
    await this.logger.warning(`WOULD REFUSE ${ctx.stepName} result for device ${String(ctx.deviceId)}: ${reason}`, {
      jobId: ctx.jobId,
    });
  }
}
