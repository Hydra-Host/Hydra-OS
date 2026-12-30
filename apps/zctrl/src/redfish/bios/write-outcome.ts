import type { BiosRefusalReason } from '@repo/utils';

import type { TransportFailureCause } from '../transport/transport-error.js';

export type BiosWriteValue = boolean | number | string | readonly string[];

export type BiosWriteRefusalReason = Extract<
  BiosRefusalReason,
  'readOnly' | 'dependent' | 'valueRejected' | 'notWritable' | 'jobQueueBusy'
>;

export interface BiosWriteTarget {
  readonly key: string;
  readonly resolvedKey: string;
  readonly parentKey: string | null;
}

export type BiosWriteFailure =
  | { readonly kind: 'unreachable'; readonly cause: TransportFailureCause | null }
  | { readonly kind: 'httpStatus'; readonly status: number }
  | { readonly kind: 'bmcMessage'; readonly message: string }
  | { readonly kind: 'readbackMismatch'; readonly readback: unknown };

export type BiosWriteOutcome = BiosWriteTarget &
  (
    | {
        readonly status: 'refused';
        readonly reason: BiosWriteRefusalReason;
        readonly patchIssued: boolean;
        readonly messageIds: readonly string[];
      }
    | { readonly status: 'absent' | 'ambiguous'; readonly patchIssued: false }
    | { readonly status: 'alreadySet'; readonly patchIssued: false; readonly current: unknown }
    | {
        readonly status: 'alreadyPending';
        readonly patchIssued: false;
        readonly current: unknown;
        readonly pending: unknown;
      }
    | {
        readonly status: 'written';
        readonly patchIssued: true;
        readonly before: unknown;
        readonly written: BiosWriteValue;
        readonly settle: 'pendingReset' | 'live';
        readonly messageIds: readonly string[];
      }
    | {
        readonly status: 'failed';
        readonly patchIssued: true;
        readonly failure: BiosWriteFailure;
        readonly messageIds: readonly string[];
      }
  );

export interface BiosStageOutcome {
  readonly ok: boolean;
  readonly outcomes: readonly BiosWriteOutcome[];
}

export function refusedWrite(
  target: BiosWriteTarget,
  reason: BiosWriteRefusalReason,
  patchIssued: boolean,
  messageIds: readonly string[] = [],
): BiosWriteOutcome {
  return { ...target, status: 'refused', reason, patchIssued, messageIds };
}

// setBiosParam callers read a skipped read-only key, and a refusal the BMC sent after the PATCH, as success
const LEGACY_REFUSAL_RESULT: Readonly<Record<BiosWriteRefusalReason, boolean | null>> = {
  readOnly: true,
  dependent: true,
  valueRejected: null,
  notWritable: null,
  jobQueueBusy: null,
};

function assertNever(value: never): never {
  throw new Error(`unhandled bios write outcome: ${JSON.stringify(value)}`);
}

export function legacyBiosResult(outcome: BiosWriteOutcome): boolean | null {
  switch (outcome.status) {
    case 'refused':
      return LEGACY_REFUSAL_RESULT[outcome.reason];
    case 'absent':
    case 'ambiguous':
    case 'failed':
      return null;
    case 'alreadySet':
    case 'alreadyPending':
    case 'written':
      return true;
    default:
      return assertNever(outcome);
  }
}

export type RedfishWireValue = string | number;

export type RedfishSettingOutcome =
  | { readonly status: 'satisfied'; readonly id: string; readonly observed: RedfishWireValue }
  | {
      readonly status: 'applied';
      readonly id: string;
      readonly before: RedfishWireValue | null;
      readonly observed: RedfishWireValue | null;
      readonly verified: boolean;
    }
  | {
      readonly status: 'pending';
      readonly id: string;
      readonly before: RedfishWireValue | null;
      readonly pending: RedfishWireValue;
    }
  | { readonly status: 'unresolved'; readonly id: string; readonly reason: 'absent' | 'ambiguous' | 'valueNotMapped' }
  | {
      readonly status: 'refused';
      readonly id: string;
      readonly reason: BiosRefusalReason;
      readonly message_ids: string[];
    }
  | { readonly status: 'failed'; readonly id: string; readonly bmc_condition: string };

export interface SettingOutcomeCodec {
  readonly decode: (raw: unknown) => RedfishWireValue | null;
  readonly condition: (failure: BiosWriteFailure, messageIds: readonly string[]) => string;
}

function pendingOutcome(
  id: string,
  before: unknown,
  pending: unknown,
  codec: SettingOutcomeCodec,
): RedfishSettingOutcome {
  const decoded = codec.decode(pending);
  if (decoded === null) return { status: 'unresolved', id, reason: 'valueNotMapped' };
  return { status: 'pending', id, before: codec.decode(before), pending: decoded };
}

export function toSettingOutcome(
  id: string,
  outcome: BiosWriteOutcome,
  codec: SettingOutcomeCodec,
): RedfishSettingOutcome {
  switch (outcome.status) {
    case 'refused':
      return { status: 'refused', id, reason: outcome.reason, message_ids: [...outcome.messageIds] };
    case 'absent':
    case 'ambiguous':
      return { status: 'unresolved', id, reason: outcome.status };
    case 'alreadySet': {
      const observed = codec.decode(outcome.current);
      return observed === null
        ? { status: 'unresolved', id, reason: 'valueNotMapped' }
        : { status: 'satisfied', id, observed };
    }
    case 'alreadyPending':
      return pendingOutcome(id, outcome.current, outcome.pending, codec);
    case 'written':
      return outcome.settle === 'pendingReset'
        ? pendingOutcome(id, outcome.before, outcome.written, codec)
        : { status: 'applied', id, before: codec.decode(outcome.before), observed: null, verified: false };
    case 'failed':
      return { status: 'failed', id, bmc_condition: codec.condition(outcome.failure, outcome.messageIds) };
    default:
      return assertNever(outcome);
  }
}
