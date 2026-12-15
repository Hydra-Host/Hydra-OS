// Pins the agent.yaml rules that guard auth, TLS and zone controller reachability, at the schema's home.
import { describe, expect, it } from 'vitest';

import { AgentConfig, DEFAULT_RPC_DEADLINE_MS } from '../index.js';

const minimal = {
  device_id: 'dev-1',
  zone_id: '00000000-0000-4000-8000-000000000001',
  bridges: [{ address: 'zctrl-1:9082' }],
  auth: { token: 'test-token' },
};

function issueMessages(input: unknown): string[] {
  const result = AgentConfig.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

describe('AgentConfig', () => {
  it('fills the secure defaults for a minimal config', () => {
    const config = AgentConfig.parse(minimal);
    expect(config.insecure).toBe(false);
    expect(config.tls).toEqual({ reject_unauthorized: true });
    expect(config.agent.log_level).toBe('info');
    expect(config.agent.rpc_deadline_ms).toBe(DEFAULT_RPC_DEADLINE_MS);
    expect(config.stacks).toBeUndefined();
    expect(config.telemetry.traces_enabled).toBe(false);
  });

  it('keeps server certificate verification on when the tls block omits it', () => {
    expect(AgentConfig.parse({ ...minimal, tls: { ca_bundle_path: '/etc/ca.crt' } }).tls.reject_unauthorized).toBe(
      true,
    );
  });

  it('keeps the RPC deadline default at 10 s', () => {
    expect(DEFAULT_RPC_DEADLINE_MS).toBe(10_000);
  });

  it('rejects an empty zone controller list', () => {
    expect(issueMessages({ ...minimal, bridges: [] })).toEqual(['at least one zone controller must be configured']);
  });

  it.each([
    ['both a token and a bootstrap token file', { token: 't', bootstrap_token_file: '/run/b' }],
    ['neither a token nor a bootstrap token file', {}],
  ])('rejects auth with %s', (_case, auth) => {
    expect(issueMessages({ ...minimal, auth })).toEqual([
      'exactly one of auth.token or auth.bootstrap_token_file must be set',
    ]);
  });

  it.each([
    ['token', { token: '' }],
    ['bootstrap_token_file', { bootstrap_token_file: '' }],
    ['credential_path', { token: 't', credential_path: '' }],
  ])('rejects an empty auth.%s', (field, auth) => {
    const result = AgentConfig.safeParse({ ...minimal, auth });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toContainEqual(expect.objectContaining({ path: ['auth', field], code: 'too_small' }));
  });

  it('rejects a missing auth section', () => {
    expect(
      AgentConfig.safeParse({ device_id: minimal.device_id, zone_id: minimal.zone_id, bridges: minimal.bridges })
        .success,
    ).toBe(false);
  });

  it('rejects the zone controller log level spelling "warning"', () => {
    expect(AgentConfig.safeParse({ ...minimal, agent: { log_level: 'warning' } }).success).toBe(false);
  });

  it.each([
    ['reconnect_backoff_initial_ms', 249],
    ['heartbeat_interval_ms', 0],
    ['max_concurrent_dispatches', 1.5],
    ['rpc_deadline_ms', -1],
  ])('rejects agent.%s = %s', (field, value) => {
    expect(AgentConfig.safeParse({ ...minimal, agent: { [field]: value } }).success).toBe(false);
  });
});
