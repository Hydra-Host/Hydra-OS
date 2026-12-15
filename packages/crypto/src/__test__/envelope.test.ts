// Pins the envelope constants (AAD-bound and metric-label values) and the sealed-envelope test.
import { describe, expect, it } from 'vitest';

import * as envelope from '../envelope';

describe('envelope constants', () => {
  it('keep their wire and label values', () => {
    expect({ ...envelope, isSealedEnvelope: undefined }).toEqual({
      FRESHNESS_WINDOW_MS: 300_000,
      SKEW_TOLERANCE_MS: 60_000,
      DIRECTION_HUB_TO_ZCTRL: 'hub_to_bridge',
      DIRECTION_ZCTRL_TO_HUB: 'bridge_to_hub',
      CURRENT_AAD_VERSION: 1,
      CURRENT_ENVELOPE_VERSION: 1,
      REASON_KEY_UNKNOWN: 'key_unknown',
      REASON_SEAL_FAILED: 'seal_failed',
      REASON_TAMPER: 'tamper',
      REASON_STALE: 'stale',
      REASON_FUTURE_SKEW: 'future_skew',
      REASON_ROUTING_MISMATCH: 'routing_mismatch',
      REASON_MALFORMED_ENVELOPE: 'malformed_envelope',
      isSealedEnvelope: undefined,
    });
  });
});

describe('isSealedEnvelope', () => {
  it.each([
    [{ envelope_v: 1 }, true],
    [{ envelope_v: undefined }, true],
    [{ payload: 1 }, false],
    [{}, false],
    [[], false],
    [null, false],
    [undefined, false],
    ['envelope_v', false],
    [1, false],
  ])('%j -> %s', (data, expected) => {
    expect(envelope.isSealedEnvelope(data)).toBe(expected);
  });
});
