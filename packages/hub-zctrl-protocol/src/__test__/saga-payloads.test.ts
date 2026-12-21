import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { agentRevokePayloadSchema } from '../agent-revoke.js';
import { CORE_SAGA_NAMES } from '../saga-names.js';
import {
  CORE_SAGA_PAYLOAD_SCHEMAS,
  CoreSagaPayloadRefused,
  type CoreSagaPayloadSchemas,
  validateCoreSagaPayload,
  ZCTRL_OWNED,
} from '../saga-payloads.js';

const PROBE_SCHEMAS = {
  provision: z.object({ status: z.enum(['provisioning', 'reprovisioning']) }).strict(),
  reboot: ZCTRL_OWNED,
} satisfies CoreSagaPayloadSchemas;

describe('CORE_SAGA_PAYLOAD_SCHEMAS', () => {
  it('decides every core saga and nothing else', () => {
    expect(Object.keys(CORE_SAGA_PAYLOAD_SCHEMAS).sort()).toEqual([...CORE_SAGA_NAMES].sort());
  });

  it('leaves every core saga payload with its zone controller schema except agent_revoke', () => {
    const { agent_revoke: _agentRevoke, ...rest } = CORE_SAGA_PAYLOAD_SCHEMAS;
    expect(new Set(Object.values(rest))).toEqual(new Set([ZCTRL_OWNED]));
    expect(CORE_SAGA_PAYLOAD_SCHEMAS.agent_revoke).toBe(agentRevokePayloadSchema);
  });
});

describe('validateCoreSagaPayload', () => {
  it('passes a zone-controller-owned saga through without parsing', () => {
    expect(() => validateCoreSagaPayload('reboot', { anything: true }, PROBE_SCHEMAS)).not.toThrow();
  });

  it('passes a saga the table does not name, such as a plugin saga', () => {
    expect(() => validateCoreSagaPayload('plugin:ufm:ib_partition_apply', { zone: 1 }, PROBE_SCHEMAS)).not.toThrow();
  });

  it('accepts a payload that its package schema parses', () => {
    expect(() => validateCoreSagaPayload('provision', { status: 'provisioning' }, PROBE_SCHEMAS)).not.toThrow();
  });

  it('refuses a payload that its package schema rejects', () => {
    expect(() => validateCoreSagaPayload('provision', { status: 'deleting' }, PROBE_SCHEMAS)).toThrow(
      CoreSagaPayloadRefused,
    );
    expect(() => validateCoreSagaPayload('provision', { status: 'provisioning', extra: 1 }, PROBE_SCHEMAS)).toThrow(
      /Refused to enqueue saga 'provision'/,
    );
  });

  it('reads only own keys, so a prototype member is not a schema', () => {
    expect(() => validateCoreSagaPayload('toString', {}, PROBE_SCHEMAS)).not.toThrow();
  });

  it('validates agent_revoke with the default table', () => {
    expect(() => validateCoreSagaPayload('agent_revoke', {})).toThrow(CoreSagaPayloadRefused);
    expect(() => validateCoreSagaPayload('agent_revoke', { scope: 'zone', reason: 'staff' })).not.toThrow();
    for (const name of CORE_SAGA_NAMES.filter((n) => n !== 'agent_revoke')) {
      expect(() => validateCoreSagaPayload(name, {})).not.toThrow();
    }
  });
});
