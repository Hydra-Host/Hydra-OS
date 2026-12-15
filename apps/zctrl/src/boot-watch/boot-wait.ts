import { BOOT_CODE } from '@repo/utils';
import { z } from 'zod';

import { sleep } from '../common/async/abortable';
import { getShutdownSignal, ShutdownRequested } from '../common/async/shutdown-signal';
import { getErrorMessage } from '../common/error-utils';
import { formatLiveCause, type LiveCause } from '../hydraos-live/hydraos-live-readiness.service';
import { throwIfPlanEnded } from '../hydraos-live/hydraos-live-wait';
import { requestedBootDevice, skipIfHydraOsLiveReady, type SkipResult } from '../oob/power/power-control-context';
import type { StepLoggerLike } from '../oob/power/power-management-service.types';
import type { PlanReader } from '../saga-framework/plan-manager-holder';
import { NonRetryableSagaError, PlanCancelled, type StepResultCarrier } from '../saga-framework/saga-runner.service';
import type { SagaContext, StepDeadline } from '../saga-framework/saga.types';

import { pendingNamesSystemUuid, type BootMarkerReader } from './boot-marker-reader';

export interface BootWaitTiming {
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  pollIntervalMs?: number;
  logIntervalMs?: number;
  powerProbeIntervalMs?: number;
}

export interface BootWaitDeps {
  plans: () => PlanReader | null;
  logger: StepLoggerLike;
  timing: BootWaitTiming;
  shutdownSignal?: () => AbortSignal | undefined;
}

const POLL_INTERVAL_MS = 5_000;
const LOG_INTERVAL_MS = 30_000;

export const iso = (ms: number): string => new Date(ms).toISOString();

// every way a boot wait can end short of success; the name lands in the step result the operator reads
export const BOOT_WAIT_OUTCOMES = [
  'pxe_decided',
  'pxe_refused',
  'pxe_no_subnet',
  'pxe_no_boot_file',
  'pxe_no_address',
  'pxe_nak',
  'pxe_silent',
  'pxe_unattributed',
  'machine_powered_off',
  'ipxe_no_chain',
  'ipxe_gave_up',
  'identity_claimed',
  'live_no_contact',
] as const;
export type BootWaitOutcome = (typeof BOOT_WAIT_OUTCOMES)[number];

// a decided boot failure; the step result carries the same { code, stage, detail } reason the live wait publishes
export class BootWaitFailed extends NonRetryableSagaError implements StepResultCarrier {
  readonly stepResult: Record<string, unknown>;

  constructor(
    readonly outcome: BootWaitOutcome,
    readonly reason: LiveCause,
    stepResult: Record<string, unknown> = {},
  ) {
    super(`${outcome}: ${formatLiveCause(reason)}`);
    this.name = 'BootWaitFailed';
    this.stepResult = { ...stepResult, outcome, reason };
  }
}

export type PollResult<T> = { done: true; value: T } | { done: false };

export interface BootWaitRun<T> {
  ctx: SagaContext;
  budgetMs: number;
  waitingFor: string;
  poll: (nowMs: number) => Promise<PollResult<T>>;
  onDeadline: (nowMs: number) => Promise<T>;
}

// the plan is re-read before every poll so a hub cancel ends the wait within one interval with PlanCancelled
export async function runBootWait<T>(deps: BootWaitDeps, run: BootWaitRun<T>): Promise<T> {
  const now = deps.timing.now ?? Date.now;
  const pause = deps.timing.sleep ?? sleep;
  const pollMs = deps.timing.pollIntervalMs ?? POLL_INTERVAL_MS;
  const logMs = deps.timing.logIntervalMs ?? LOG_INTERVAL_MS;
  const shutdown = (deps.shutdownSignal ?? getShutdownSignal)();
  const { ctx } = run;
  const startedAt = now();
  const deadlineAt = startedAt + run.budgetMs;
  await publishDeadline(ctx, deps.logger, { deadline_at_ms: deadlineAt, budget_ms: run.budgetMs });

  let lastLog = startedAt;
  while (true) {
    await throwIfPlanEnded(ctx, deps.plans, deps.logger);
    const nowMs = now();
    const result = await run.poll(nowMs);
    if (result.done) return result.value;
    if (nowMs >= deadlineAt) return run.onDeadline(nowMs);
    if (nowMs - lastLog >= logMs) {
      lastLog = nowMs;
      const elapsed = Math.trunc((nowMs - startedAt) / 1000);
      await deps.logger.info(
        `Still waiting for ${run.waitingFor} (${elapsed}s of ${Math.trunc(run.budgetMs / 1000)}s)`,
        {
          jobId: ctx.jobId,
        },
      );
    }
    await pause(Math.min(pollMs, deadlineAt - nowMs), ctx.signal);
    if (shutdown?.aborted === true)
      throw new ShutdownRequested(`${ctx.stepName} aborted: zone controller shutting down`);
    if (ctx.signal?.aborted === true) throw new Error(`${ctx.stepName} aborted: the saga released this step`);
  }
}

async function publishDeadline(ctx: SagaContext, logger: StepLoggerLike, deadline: StepDeadline): Promise<void> {
  if (ctx.publishDeadline === undefined) return;
  try {
    await ctx.publishDeadline(deadline);
  } catch (error) {
    await logger.warning(`${ctx.stepName} deadline publish failed: ${getErrorMessage(error)}`, { jobId: ctx.jobId });
  }
}

export interface AdvisoryBootWait {
  advise: (ctx: SagaContext) => Promise<unknown>;
}

// provision and commission end on wait_for_brokkr_live, so a slow post or a later boot nic must not fail them here
export async function adviseBootWait<T>(
  ctx: SagaContext,
  logger: StepLoggerLike,
  wait: () => Promise<T>,
): Promise<T | Record<string, unknown>> {
  try {
    return await wait();
  } catch (error) {
    if (error instanceof PlanCancelled || error instanceof ShutdownRequested) throw error;
    if (ctx.signal?.aborted === true) throw error;
    const failed = error instanceof BootWaitFailed ? error : null;
    if (failed?.outcome === 'identity_claimed') throw error;
    const reason: LiveCause = failed?.reason ?? {
      code: BOOT_CODE.unevaluated,
      stage: null,
      detail: `the boot wait could not run (${getErrorMessage(error)})`,
    };
    const message = formatLiveCause(reason);
    ctx.attachWarning?.({ code: reason.code, message });
    await logger.warning(
      `${ctx.stepName} ended without confirming the boot; wait_for_brokkr_live decides: ${message}`,
      { jobId: ctx.jobId },
    );
    return failed === null ? { advisory: true, outcome: null, reason } : { ...failed.stepResult, advisory: true };
  }
}

const stampMs = z.number().int().nonnegative();
const poweredOnSchema = z.object({ powered_on_at_ms: stampMs }).transform((result) => result.powered_on_at_ms);
const poweredOffSchema = z.object({ powered_off_at_ms: stampMs }).transform((result) => result.powered_off_at_ms);

// strongest first: the command stamp bounds the boot exactly; a verified power-off precedes every request of the next boot;
// the verified power-on trails the boot by one poll and is all a plan persisted before the command stamp existed carries
const BOOT_ANCHORS: ReadonlyArray<{ steps: readonly string[]; stamp: z.ZodType<number, z.ZodTypeDef, unknown> }> = [
  { steps: ['power_on', 'live_reboot_power_on'], stamp: poweredOnSchema },
  { steps: ['verify_power_off', 'live_reboot_verify_power_off'], stamp: poweredOffSchema },
  { steps: ['verify_power_on', 'live_reboot_verify_power_on'], stamp: poweredOnSchema },
];

// newest stamp of the strongest class present, then the plan start; newest because a rewind re-runs a step
export async function bootExpectedSinceMs(ctx: SagaContext, deps: BootWaitDeps): Promise<number> {
  for (const { steps, stamp } of BOOT_ANCHORS) {
    const stamps = steps.flatMap((step) => {
      const parsed = stamp.safeParse(ctx.stepResults[step]);
      return parsed.success ? [parsed.data] : [];
    });
    if (stamps.length > 0) return Math.max(...stamps);
  }
  const plan = await deps.plans()?.getPlan(ctx.planId);
  const startedSec = plan?.started_at ?? plan?.created_at;
  return startedSec === undefined ? (deps.timing.now ?? Date.now)() : startedSec * 1000;
}

const resolvedMacsSchema = z.object({
  measured: z.boolean(),
  macs: z.array(z.string()),
  systemUuid: z.string().nullable().optional(),
});

export interface BootAttribution {
  measured: boolean;
  macs: string[];
  systemUuid: string | null;
}

// resolve_pxe_macs decides for enrich; the sagas without it fall back to the chain markers the zone
// controller wrote for this device
export async function attributeBoot(ctx: SagaContext, markers: BootMarkerReader): Promise<BootAttribution> {
  const resolved = resolvedMacsSchema.safeParse(ctx.stepResults['resolve_pxe_macs']);
  if (resolved.success) {
    const systemUuid = resolved.data.systemUuid ?? null;
    return resolved.data.measured
      ? { measured: true, macs: resolved.data.macs, systemUuid }
      : { measured: false, macs: [], systemUuid };
  }
  const macs = await markers.findChainedMacsForDevice(String(ctx.deviceId));
  return { measured: macs.length > 0, macs, systemUuid: null };
}

const chainedBootSchema = z.object({ chained: z.literal(true), mac: z.string().min(1) });

// the mac the chain wait tied to this machine; enrich carries its plan id as the device, so no chain marker names it
export function chainedBootMac(ctx: SagaContext): string | null {
  const chained = chainedBootSchema.safeParse(ctx.stepResults['wait_for_ipxe_chain']);
  return chained.success ? chained.data.mac : null;
}

// a boot served since power-on that names this device, or whose pending facts name this bmc or carry its system uuid,
// attributes its mac after the fact
export async function attributeBootLate(
  ctx: SagaContext,
  markers: BootMarkerReader,
  bmcIp: string,
  systemUuid: string | null,
  sinceMs: number,
): Promise<string[]> {
  const macs: string[] = [];
  for (const boot of await markers.findBootsSince(sinceMs)) {
    if (boot.marker.deviceId === String(ctx.deviceId)) {
      macs.push(boot.mac);
      continue;
    }
    const pending = await markers.readPending(boot.mac);
    if (pending === null) continue;
    if (pending.ipmi_ip === bmcIp || pendingNamesSystemUuid(pending, systemUuid)) macs.push(boot.mac);
  }
  return macs;
}

// the device the hub records this machine's system uuid as, when that is a real record other than the plan's own
export async function findForeignClaim(
  ctx: SagaContext,
  markers: BootMarkerReader,
  systemUuid: string | null,
): Promise<string | null> {
  if (systemUuid === null) return null;
  const claim = await markers.findClaim(systemUuid);
  if (claim === null || claim.placeholder || claim.deviceId === String(ctx.deviceId)) return null;
  return claim.deviceId;
}

export interface ClaimedBoot {
  mac: string;
  atMs: number;
}

export function identityClaimed(
  claimedBy: string,
  bmcIp: string,
  systemUuid: string | null,
  boot: ClaimedBoot | null,
  stepResult: Record<string, unknown>,
): BootWaitFailed {
  const consequence =
    boot === null
      ? 'a network boot would be served as that device instead of being discovered'
      : `the PXE boot from ${boot.mac} at ${iso(boot.atMs)} was served as that device and wrote no discovery:pending record`;
  return new BootWaitFailed(
    'identity_claimed',
    {
      code: BOOT_CODE.identityClaimed,
      stage: 'chain',
      detail: `the hub still records ${claimedIdentity(bmcIp, systemUuid, boot)} as device ${claimedBy}; ${consequence}`,
    },
    { ...stepResult, claimed_by: claimedBy, system_uuid: systemUuid },
  );
}

// the chain wait ties the boot to this machine by mac alone, so it may hold no uuid
function claimedIdentity(bmcIp: string, systemUuid: string | null, boot: ClaimedBoot | null): string {
  if (systemUuid !== null) return `system UUID ${systemUuid}, which BMC ${bmcIp} reports,`;
  if (boot !== null) return `MAC ${boot.mac}, which the machine at BMC ${bmcIp} booted from,`;
  return `an identity the machine at BMC ${bmcIp} reports`;
}

export function skipUnlessNetworkBooting(ctx: SagaContext): SkipResult | null {
  const skip = skipIfHydraOsLiveReady(ctx);
  if (skip !== null) return skip;
  const bootDevice = requestedBootDevice(ctx);
  if (bootDevice !== 'pxe') {
    return { skipped: true, reason: `Device is not network booting (boot_device=${String(bootDevice)})` };
  }
  return null;
}
