import { afterEach, describe, expect, it } from 'vitest';

import { buildAgentAuthConfig, getAgentAuthConfig, resetAgentAuthConfigForTests } from '../agent-auth.config';

afterEach(() => {
  resetAgentAuthConfigForTests();
});

describe('buildAgentAuthConfig', () => {
  it('defaults token_bytes=32 and discovery_ttl_s=86400', () => {
    const cfg = buildAgentAuthConfig({});
    expect(cfg.tokenBytes).toBe(32);
    expect(cfg.discoveryTtlS).toBe(86_400);
  });

  it('applies env overrides', () => {
    const cfg = buildAgentAuthConfig({
      AGENT_AUTH_TOKEN_BYTES: '48',
      AGENT_AUTH_DISCOVERY_TTL_S: '3600',
    });
    expect(cfg.tokenBytes).toBe(48);
    expect(cfg.discoveryTtlS).toBe(3600);
  });

  it('defaults bootstrap_ttl_s to 900 and applies the env override', () => {
    expect(buildAgentAuthConfig({}).bootstrapTtlS).toBe(900);
    expect(buildAgentAuthConfig({ AGENT_AUTH_BOOTSTRAP_TTL_S: '120' }).bootstrapTtlS).toBe(120);
    expect(buildAgentAuthConfig({ AGENT_AUTH_BOOTSTRAP_TTL_S: 'soon' }).bootstrapTtlS).toBe(900);
  });

  it('falls back to the default bootstrap_ttl_s when the value is zero or negative', () => {
    expect(buildAgentAuthConfig({ AGENT_AUTH_BOOTSTRAP_TTL_S: '0' }).bootstrapTtlS).toBe(900);
    expect(buildAgentAuthConfig({ AGENT_AUTH_BOOTSTRAP_TTL_S: '-1' }).bootstrapTtlS).toBe(900);
    expect(buildAgentAuthConfig({ AGENT_AUTH_BOOTSTRAP_TTL_S: '-900' }).bootstrapTtlS).toBe(900);
  });

  it('turns bootstrap images on unless AGENT_AUTH_BOOTSTRAP_ENABLED is explicitly false', () => {
    expect(buildAgentAuthConfig({}).bootstrapEnabled).toBe(true);
    expect(buildAgentAuthConfig({ AGENT_AUTH_BOOTSTRAP_ENABLED: '' }).bootstrapEnabled).toBe(true);
    expect(buildAgentAuthConfig({ AGENT_AUTH_BOOTSTRAP_ENABLED: 'yes' }).bootstrapEnabled).toBe(true);
    expect(buildAgentAuthConfig({ AGENT_AUTH_BOOTSTRAP_ENABLED: ' TRUE ' }).bootstrapEnabled).toBe(true);
    expect(buildAgentAuthConfig({ AGENT_AUTH_BOOTSTRAP_ENABLED: 'false' }).bootstrapEnabled).toBe(false);
    expect(buildAgentAuthConfig({ AGENT_AUTH_BOOTSTRAP_ENABLED: ' FALSE ' }).bootstrapEnabled).toBe(false);
  });

  it('defaults the device max lifetime to 7 days', () => {
    expect(buildAgentAuthConfig({}).deviceMaxLifetimeS).toBe(604_800);
    expect(buildAgentAuthConfig({ AGENT_AUTH_DEVICE_MAX_LIFETIME_S: '0' }).deviceMaxLifetimeS).toBe(604_800);
    expect(buildAgentAuthConfig({ AGENT_AUTH_DEVICE_MAX_LIFETIME_S: 'soon' }).deviceMaxLifetimeS).toBe(604_800);
    expect(buildAgentAuthConfig({ AGENT_AUTH_DEVICE_MAX_LIFETIME_S: '3600' }).deviceMaxLifetimeS).toBe(3600);
  });

  it('defaults session integrity to enforce', () => {
    expect(buildAgentAuthConfig({}).sessionIntegrityMode).toBe('enforce');
    expect(buildAgentAuthConfig({ AGENT_AUTH_SESSION_INTEGRITY_MODE: ' Observe ' }).sessionIntegrityMode).toBe('observe');
    expect(buildAgentAuthConfig({ AGENT_AUTH_SESSION_INTEGRITY_MODE: 'off' }).sessionIntegrityMode).toBe('enforce');
  });

  it('defaults the session recheck to 30 seconds', () => {
    expect(buildAgentAuthConfig({}).sessionRecheckS).toBe(30);
    expect(buildAgentAuthConfig({ AGENT_AUTH_SESSION_RECHECK_S: '0' }).sessionRecheckS).toBe(30);
    expect(buildAgentAuthConfig({ AGENT_AUTH_SESSION_RECHECK_S: '5' }).sessionRecheckS).toBe(5);
  });

  it('allows unbound sessions unless explicitly false', () => {
    expect(buildAgentAuthConfig({}).allowUnboundSessions).toBe(true);
    expect(buildAgentAuthConfig({ AGENT_AUTH_ALLOW_UNBOUND_SESSIONS: 'false' }).allowUnboundSessions).toBe(false);
    expect(buildAgentAuthConfig({ AGENT_AUTH_ALLOW_UNBOUND_SESSIONS: '0' }).allowUnboundSessions).toBe(true);
  });

  it('enforces minimum token_bytes of 16', () => {
    const cfg = buildAgentAuthConfig({ AGENT_AUTH_TOKEN_BYTES: '4' });
    expect(cfg.tokenBytes).toBe(16);
  });

  it('falls back to default token_bytes on garbage input', () => {
    const cfg = buildAgentAuthConfig({ AGENT_AUTH_TOKEN_BYTES: 'abc' });
    expect(cfg.tokenBytes).toBe(32);
  });

  it('falls back to default discovery_ttl_s on garbage input', () => {
    const cfg = buildAgentAuthConfig({ AGENT_AUTH_DISCOVERY_TTL_S: 'not-a-number' });
    expect(cfg.discoveryTtlS).toBe(86_400);
  });
});

describe('getAgentAuthConfig', () => {
  it('returns the cached instance on subsequent calls', () => {
    const a = getAgentAuthConfig();
    const b = getAgentAuthConfig();
    expect(a).toBe(b);
  });
});
