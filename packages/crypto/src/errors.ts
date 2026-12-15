import { type DIRECTION_HUB_TO_ZCTRL, type DIRECTION_ZCTRL_TO_HUB, REASON_KEY_UNKNOWN } from './envelope';

export type SealDirection = typeof DIRECTION_HUB_TO_ZCTRL | typeof DIRECTION_ZCTRL_TO_HUB;

export interface SealOpenErrorInit {
  zoneId?: string | null;
  jobId?: string | null;
  direction?: string | null;
  reason?: string | null;
}

export type SealErrorContext = SealOpenErrorInit;

// `reason` is the metric label; the primitive layer leaves it null. The message never carries key material or ciphertext.
export class SealOpenError extends Error {
  readonly zoneId: string | null;
  readonly jobId: string | null;
  readonly direction: string | null;
  readonly reason: string | null;

  constructor(message = 'seal/open failed', init: SealOpenErrorInit = {}, options: ErrorOptions = {}) {
    super(message, options);
    this.name = 'SealOpenError';
    this.zoneId = init.zoneId ?? null;
    this.jobId = init.jobId ?? null;
    this.direction = init.direction ?? null;
    this.reason = init.reason ?? null;
  }
}

// Metric label `reason="key_unknown"` unless the caller supplies one. Raised when the envelope is well-formed but the receiver lacks the static key (e.g. zone not yet enrolled); never raised by the primitive layer.
export class SealKeyUnknownError extends SealOpenError {
  constructor(message = 'seal key unknown', init: SealOpenErrorInit = {}, options: ErrorOptions = {}) {
    super(message, { ...init, reason: init.reason ?? REASON_KEY_UNKNOWN }, options);
    this.name = 'SealKeyUnknownError';
  }
}
