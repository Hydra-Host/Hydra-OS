import { describe, expect, it } from 'vitest';

import { AGENT_REVOKE_REASONS, agentRevokePayloadSchema } from '../agent-revoke.js';

const DEVICE_ID = '11111111-2222-4333-8444-555555555555';

describe('agentRevokePayloadSchema', () => {
  it('accepts a device scope with a uuid', () => {
    expect(agentRevokePayloadSchema.safeParse({ scope: 'device', device_id: DEVICE_ID, reason: 'staff' }).success).toBe(
      true,
    );
  });

  it('accepts a zone scope', () => {
    expect(agentRevokePayloadSchema.safeParse({ scope: 'zone', reason: 'staff' }).success).toBe(true);
  });

  it.each([...AGENT_REVOKE_REASONS])('accepts the reason %s', (reason) => {
    expect(agentRevokePayloadSchema.safeParse({ scope: 'zone', reason }).success).toBe(true);
  });

  it('refuses a device scope without device_id', () => {
    expect(agentRevokePayloadSchema.safeParse({ scope: 'device', reason: 'staff' }).success).toBe(false);
  });

  it('refuses a device scope with a device_id that is not a uuid', () => {
    expect(agentRevokePayloadSchema.safeParse({ scope: 'device', device_id: 'dev-1', reason: 'staff' }).success).toBe(
      false,
    );
  });

  it('refuses an unknown reason', () => {
    expect(agentRevokePayloadSchema.safeParse({ scope: 'zone', reason: 'because' }).success).toBe(false);
  });

  it('refuses an extra key', () => {
    expect(agentRevokePayloadSchema.safeParse({ scope: 'zone', reason: 'staff', device_id: DEVICE_ID }).success).toBe(
      false,
    );
  });
});
