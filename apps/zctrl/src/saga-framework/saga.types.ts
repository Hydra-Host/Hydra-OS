import type { BmcIdentityWarningCode } from '@repo/redfish-identity';
import type { BootCode, StepGroupId } from '@repo/utils';
import type { ZodTypeAny } from 'zod';

export interface StepWarning {
  code: BootCode | BmcIdentityWarningCode;
  message: string;
}

export interface StepDeadline {
  deadline_at_ms: number;
  budget_ms: number;
}

export interface RecoveryAction {
  rewindTo: string;
  description: string;
}

export interface HostResetRecord {
  readonly resetAtMs: number;
  readonly bmcStack: string;
}

export interface SagaContext<P = Record<string, unknown>> {
  planId: string;
  stepName: string;
  deviceId: unknown;
  payload: P;
  jobId: string;
  attempt: number;
  metadata: Record<string, unknown>;
  stepResults: Record<string, unknown>;
  signal?: AbortSignal;
  workId?: string;
  // a wait step publishes its own deadline once it knows it; the runner sends it beside the running result
  publishDeadline?: (deadline: StepDeadline) => Promise<void>;
  // a warning rides the step's completion notification beside its result, so a completed step can still flag one
  attachWarning?: (warning: StepWarning) => void;
  recordHostReset?: (record: HostResetRecord) => Promise<void>;
}

export interface SagaStepExecutor {
  execute: (ctx: SagaContext) => Promise<unknown>;
}

export interface SagaStepDef<P = Record<string, unknown>> {
  name: string;
  operation?: string;
  group?: StepGroupId;
  effect?: SagaStepEffect;
  execute: (ctx: SagaContext<P>) => Promise<unknown>;
  recovery?: RecoveryAction[];
  maxAttempts?: number;
  // the result echoes dispatched payload values (SSH keys, tokens), so the persisted plan holds it encrypted
  encryptResult?: boolean;
}

export interface SagaSteps {
  name: string;
  steps: SagaStepDef[];
}

export interface SagaDef extends SagaSteps {
  payloadSchema: ZodTypeAny;
}

export type RewindTo = string;

// absent means 'mutating': a step that declares nothing is assumed to touch hardware
export type SagaStepEffect = 'read' | 'mutating';

export function stepEffect(step: { readonly effect?: SagaStepEffect }): SagaStepEffect {
  return step.effect ?? 'mutating';
}
