export const SESSION_INTEGRITY_MODES = ['observe', 'enforce'] as const;
export type SessionIntegrityMode = (typeof SESSION_INTEGRITY_MODES)[number];

export const SESSION_REFUSAL_REASONS = [
  'token_lifetime',
  'peer_mismatch',
  'boot_mismatch',
  'unbound_session',
  'work_session_mismatch',
  'meta_lookup_failed',
  'meta_device_empty',
  'token_gone',
] as const;
export type SessionRefusalReason = (typeof SESSION_REFUSAL_REASONS)[number];

export interface RefusalDecision {
  refuse: boolean;
  line: string | null;
}

// an undefined mode means the host has no policy (the admin channel): no refusal and no log
export function decideRefusal(
  mode: SessionIntegrityMode | undefined,
  reason: SessionRefusalReason,
  detail: string,
): RefusalDecision {
  if (mode === undefined) return { refuse: false, line: null };
  if (mode === 'observe') return { refuse: false, line: `WOULD REFUSE reason=${reason} ${detail}` };
  return { refuse: true, line: `REFUSED reason=${reason} ${detail}` };
}

export interface SessionIntegrityDeps {
  mode: SessionIntegrityMode;
  recheckS: number;
  allowUnboundSessions: boolean;
}

export const SESSION_TOKEN_STATES = ['live', 'gone', 'expired', 'revoked'] as const;
export type SessionTokenState = (typeof SESSION_TOKEN_STATES)[number];

export interface ExpectedBoot {
  bootId: string | null;
  intentPlanId: string | null;
  revoked: boolean;
}

export interface SessionBootPort {
  readonly mode: SessionIntegrityMode;
  readonly allowUnboundSessions: boolean;
  expectedBoot(deviceId: string): Promise<ExpectedBoot | null>;
}
