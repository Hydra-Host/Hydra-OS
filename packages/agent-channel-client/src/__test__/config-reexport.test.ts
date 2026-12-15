// Proves the client package re-exports the protocol package's AgentConfig, not a copy that could drift.
import { describe, expect, it } from 'vitest';

import * as protocol from '@repo/zctrl-agent-protocol';

import * as config from '../config';
import * as client from '../index';

describe('AgentConfig re-export', () => {
  it('exposes the protocol schema and RPC deadline through ./config and the package root', () => {
    expect(config.AgentConfig).toBe(protocol.AgentConfig);
    expect(client.AgentConfig).toBe(protocol.AgentConfig);
    expect(config.DEFAULT_RPC_DEADLINE_MS).toBe(protocol.DEFAULT_RPC_DEADLINE_MS);
    expect(client.DEFAULT_RPC_DEADLINE_MS).toBe(protocol.DEFAULT_RPC_DEADLINE_MS);
  });

  it('keeps loadConfig and the credential path default in the client package', () => {
    expect(typeof client.loadConfig).toBe('function');
    expect(client.DEFAULT_AGENT_CREDENTIAL_PATH).toBe('/run/brokkr/agent-credential');
    expect('loadConfig' in protocol).toBe(false);
  });
});
