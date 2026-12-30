// proves the manager env vars set its fallback for settings a zone leaves unset.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { simRedfishOrigin } from '@repo/monitoring-common';
import { describe, expect, it } from 'vitest';

import { loadTelegrafManagerConfig } from '../telegraf-manager.config';

describe('loadTelegrafManagerConfig zone fallbacks', () => {
  it('uses the shared defaults when no env var is set', () => {
    expect(loadTelegrafManagerConfig({})).toMatchObject({ pingCount: 3, halfOpenCooldownSeconds: 300 });
  });

  it('takes the ping count and throttle cooldown from env', () => {
    expect(
      loadTelegrafManagerConfig({ TELEGRAF_PING_COUNT: '5', TELEGRAF_HALF_OPEN_COOLDOWN_SECONDS: '120' }),
    ).toMatchObject({ pingCount: 5, halfOpenCooldownSeconds: 120 });
  });

  it('refuses a ping count the panel would also reject, rather than rendering it', () => {
    expect(() => loadTelegrafManagerConfig({ TELEGRAF_PING_COUNT: '0' })).toThrow();
    expect(() => loadTelegrafManagerConfig({ TELEGRAF_PING_COUNT: '2.5' })).toThrow();
  });

  it('refuses a throttle cooldown or probe timeout the panel would also reject, rather than adopting it', () => {
    expect(() => loadTelegrafManagerConfig({ TELEGRAF_HALF_OPEN_COOLDOWN_SECONDS: '5' })).toThrow();
    expect(() => loadTelegrafManagerConfig({ TELEGRAF_HALF_OPEN_COOLDOWN_SECONDS: '7200' })).toThrow();
    expect(() => loadTelegrafManagerConfig({ TELEGRAF_PROBE_TIMEOUT_SECONDS: '0.5' })).toThrow();
  });

  it('reads the BMC concurrency env vars the zone controller already honours, so one setting caps both', () => {
    expect(loadTelegrafManagerConfig({})).toMatchObject({ hostConcurrency: { redfish: 3, ipmi: 1 } });
    expect(
      loadTelegrafManagerConfig({ MONITORING_HOST_REDFISH_CONCURRENCY: '2', MONITORING_HOST_IPMI_CONCURRENCY: '2' }),
    ).toMatchObject({ hostConcurrency: { redfish: 2, ipmi: 2 } });
  });

  it('takes the tier thresholds and probe timeout from env', () => {
    expect(
      loadTelegrafManagerConfig({
        TELEGRAF_TIER_DEGRADE_AFTER: '4',
        TELEGRAF_TIER_UNAUTHORIZED_AFTER: '5',
        TELEGRAF_TIER_SUSPEND_AFTER: '6',
        TELEGRAF_TIER_RECOVER_SUCCESSES: '7',
        TELEGRAF_PROBE_TIMEOUT_SECONDS: '15',
      }),
    ).toMatchObject({
      tierThresholds: { degradeAfter: 4, unauthorizedAfter: 5, suspendAfter: 6, recoverSuccesses: 7 },
      probeTimeoutSeconds: 15,
    });
  });
});

describe('loadTelegrafManagerConfig log level', () => {
  // per-probe debug lines grow with device count, so a zone controller must not print them unless asked
  it('hides debug lines unless LOG_LEVEL asks for them', () => {
    expect(loadTelegrafManagerConfig({}).logLevels).not.toContain('debug');
    expect(loadTelegrafManagerConfig({ LOG_LEVEL: 'info' }).logLevels).toEqual(['log', 'warn', 'error', 'fatal']);
    expect(loadTelegrafManagerConfig({ LOG_LEVEL: 'DEBUG' }).logLevels).toContain('debug');
  });

  it('keeps errors at every level and drops warnings only at error', () => {
    expect(loadTelegrafManagerConfig({ LOG_LEVEL: 'warning' }).logLevels).toEqual(['warn', 'error', 'fatal']);
    expect(loadTelegrafManagerConfig({ LOG_LEVEL: 'error' }).logLevels).toEqual(['error', 'fatal']);
  });

  it('refuses an unknown level rather than silently printing everything', () => {
    expect(() => loadTelegrafManagerConfig({ LOG_LEVEL: 'trace' })).toThrow(/LOG_LEVEL/);
  });
});

describe('loadTelegrafManagerConfig tls', () => {
  // bmc certificates are self-signed fleet-wide, so verification stays off unless an operator opts in
  it('verifies bmc certificates only when REDFISH_TLS_VERIFY is true', () => {
    expect(loadTelegrafManagerConfig({}).redfishTlsVerify).toBe(false);
    expect(loadTelegrafManagerConfig({ REDFISH_TLS_VERIFY: 'TRUE' }).redfishTlsVerify).toBe(true);
    expect(loadTelegrafManagerConfig({ REDFISH_TLS_VERIFY: 'no' }).redfishTlsVerify).toBe(false);
  });

  it('gives owned.conf to the official telegraf image group unless TELEGRAF_CONF_GID names another', () => {
    expect(loadTelegrafManagerConfig({}).confGid).toBe(999);
    expect(loadTelegrafManagerConfig({ TELEGRAF_CONF_GID: '101' }).confGid).toBe(101);
    expect(() => loadTelegrafManagerConfig({ TELEGRAF_CONF_GID: '-1' })).toThrow();
  });
});

describe('loadTelegrafManagerConfig simulator Redfish', () => {
  it('reads the simulator env the way the zone controller does', () => {
    expect(loadTelegrafManagerConfig({}).simRedfish).toEqual({ enabled: false, cidr: null, port: 8443 });
    expect(
      loadTelegrafManagerConfig({
        LOCAL_SIMULATION_ENABLED: 'true',
        SIM_BMC_CIDR: '192.168.105.0/24',
        SIM_REDFISH_PORT: '18_443',
      }).simRedfish,
    ).toEqual({ enabled: true, cidr: '192.168.105.0/24', port: 18443 });
  });

  it('simulates every BMC when SIM_BMC_CIDR is unset, as the zone controller does', () => {
    const sim = loadTelegrafManagerConfig({ LOCAL_SIMULATION_ENABLED: 'true' }).simRedfish;

    expect(simRedfishOrigin('10.9.9.9', sim)).toBe('http://10.9.9.9:8443');
  });

  it('simulates nothing while local simulation is off', () => {
    const sim = loadTelegrafManagerConfig({ SIM_BMC_CIDR: '192.168.105.0/24' }).simRedfish;

    expect(simRedfishOrigin('192.168.105.9', sim)).toBeUndefined();
  });

  it('fails the boot on a port the zone controller would reject', () => {
    expect(() => loadTelegrafManagerConfig({ SIM_REDFISH_PORT: '84x3' })).toThrow();
    expect(() => loadTelegrafManagerConfig({ SIM_REDFISH_PORT: '84430' })).toThrow();
    expect(() => loadTelegrafManagerConfig({ SIM_REDFISH_PORT: '0' })).toThrow();
  });

  it('treats an empty SIM_BMC_CIDR as unset rather than a cidr that matches nothing', () => {
    const sim = loadTelegrafManagerConfig({ LOCAL_SIMULATION_ENABLED: 'true', SIM_BMC_CIDR: '' }).simRedfish;

    expect(sim.cidr).toBeNull();
    expect(simRedfishOrigin('10.9.9.9', sim)).toBe('http://10.9.9.9:8443');
  });
});

describe('image defaults', () => {
  const dockerfile = readFileSync(join(__dirname, '../../../Dockerfile'), 'utf8');

  it.each(['TELEGRAF_OWNED_CONF_PATH', 'TELEGRAF_BASE_CONF_PATH', 'TELEGRAF_CONF_GID'])(
    'the Dockerfile sets %s to the default of the app',
    (name) => {
      const values = [...dockerfile.matchAll(new RegExp(`\\b${name}=(\\S+)`, 'g'))].map((match) => match[1]);
      expect(values).toHaveLength(1);

      const env = {
        TELEGRAF_MANAGER_OWNS_BASE: 'true',
        ZONE_ID: 'zone-1',
        TELEGRAF_HOSTNAME: 'telegraf-1',
        BRIDGE_NODE_NAME: 'node-1',
        THANOS_CONFIGURED: 'false',
        CLICKHOUSE_CONFIGURED: 'false',
      };
      expect(loadTelegrafManagerConfig({ ...env, [name]: values[0] })).toEqual(loadTelegrafManagerConfig(env));
    },
  );
});
