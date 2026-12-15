export {
  CURRENT_AAD_VERSION,
  CURRENT_ENVELOPE_VERSION,
  DIRECTION_HUB_TO_ZCTRL,
  DIRECTION_ZCTRL_TO_HUB,
  FRESHNESS_WINDOW_MS,
  REASON_FUTURE_SKEW,
  REASON_KEY_UNKNOWN,
  REASON_MALFORMED_ENVELOPE,
  REASON_ROUTING_MISMATCH,
  REASON_SEAL_FAILED,
  REASON_STALE,
  REASON_TAMPER,
  SKEW_TOLERANCE_MS,
} from '@repo/crypto';

export interface Envelope {
  envelope_v: number;
  aad: Record<string, unknown>;
  eph_pub: string;
  ciphertext: string;
  tag: string;
}

export interface ExpectedRouting {
  zoneId: string;
  queueName: string;
}
