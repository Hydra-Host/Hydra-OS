import { describe, expect, it } from 'vitest';

import { decideRefusal, SESSION_REFUSAL_REASONS, SESSION_TOKEN_STATES } from '../session-integrity';

describe('decideRefusal', () => {
  it('returns no refusal and no line when no mode is set', () => {
    expect(decideRefusal(undefined, 'peer_mismatch', 'x')).toEqual({ refuse: false, line: null });
  });

  it('logs WOULD REFUSE and does not refuse in observe', () => {
    expect(decideRefusal('observe', 'peer_mismatch', 'device_id=d1')).toEqual({
      refuse: false,
      line: 'WOULD REFUSE reason=peer_mismatch device_id=d1',
    });
  });

  it('refuses in enforce', () => {
    expect(decideRefusal('enforce', 'peer_mismatch', 'device_id=d1')).toEqual({
      refuse: true,
      line: 'REFUSED reason=peer_mismatch device_id=d1',
    });
  });

  it('lists eight refusal reasons and four token states', () => {
    expect(SESSION_REFUSAL_REASONS).toHaveLength(8);
    expect(SESSION_TOKEN_STATES).toHaveLength(4);
    expect(new Set(SESSION_REFUSAL_REASONS).size).toBe(8);
    expect(new Set(SESSION_TOKEN_STATES).size).toBe(4);
  });
});
