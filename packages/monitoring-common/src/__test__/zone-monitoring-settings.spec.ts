import { describe, expect, it } from 'vitest';
import {
  checkZoneMonitoringSettings,
  EMPTY_ZONE_MONITORING_SETTINGS,
  settingsFromRows,
  settingsToRowChanges,
  telegrafAtomFrom,
  ZONE_MONITORING_KEYS,
  zoneMonitoringResponse,
} from '../zone-monitoring-settings';
import {
  TELEGRAF_DEFAULT_AGENT_INTERVAL_SECONDS,
  TELEGRAF_DEFAULT_FLUSH_INTERVAL_SECONDS,
  TELEGRAF_DEFAULT_METRIC_BATCH_SIZE,
  TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT,
  zoneTelegrafConfigSchema,
} from '../zone-telegraf-config';

describe('zone monitoring rows', () => {
  // a setting stored in a row but left out of the atom would save fine and never reach a zone controller or the manager
  it('carries every numeric setting from its row into the atom the zone controllers read', () => {
    const numeric = Object.entries(ZONE_MONITORING_KEYS).filter(
      ([field]) => !['addendum', 'disabledSources', 'remoteWrite', 'ext'].includes(field),
    );
    const atom = JSON.stringify(
      telegrafAtomFrom(settingsFromRows(numeric.map(([, key], i) => ({ key, value: 1000 + i }))), []),
    );

    numeric.forEach(([field], i) => {
      expect({ field, inAtom: atom.includes(`:${1000 + i}`) }).toEqual({ field, inAtom: true });
    });
  });

  it('round-trips settings through rows, with null meaning no row', () => {
    const settings = { ...EMPTY_ZONE_MONITORING_SETTINGS, healthIntervalSeconds: 900, addendum: '[[inputs.ping]]\n' };
    const { upserts, deletes } = settingsToRowChanges(settings);

    expect(upserts).toEqual([
      { key: 'telegraf.interval_seconds.health', value: 900 },
      { key: 'telegraf.addendum', value: '[[inputs.ping]]\n' },
    ]);
    expect(deletes).toHaveLength(Object.keys(ZONE_MONITORING_KEYS).length - 2);
    expect(settingsFromRows(upserts)).toEqual(settings);
  });

  it('publishes saved zone controller timings in the atom fields they parse, leaving unset ones null', () => {
    const settings = settingsFromRows([
      { key: 'telegraf.bridge.active_device_rescan_seconds', value: 900 },
      { key: 'telegraf.bridge.state_refresh_seconds', value: 240 },
    ]);
    const atom = zoneTelegrafConfigSchema.parse(telegrafAtomFrom(settings, []));

    expect(atom).toMatchObject({
      activeDeviceRescanSeconds: 900,
      unresolvedRetrySeconds: null,
      snmpProbeSeconds: null,
      stateRefreshSeconds: 240,
    });
  });

  it('publishes saved throttle and BMC load settings in the atom fields the zone controller and manager parse', () => {
    const settings = settingsFromRows([
      { key: 'telegraf.tier.suspend_after', value: 5 },
      { key: 'telegraf.manager.redfish_host_concurrency', value: 2 },
      { key: 'telegraf.manager.probe_timeout_seconds', value: 15 },
      { key: 'telegraf.bridge.target_refresh_seconds', value: 600 },
    ]);
    const atom = zoneTelegrafConfigSchema.parse(telegrafAtomFrom(settings, []));

    expect(atom).toMatchObject({
      suspendAfter: 5,
      degradeAfter: null,
      redfishHostConcurrency: 2,
      ipmiHostConcurrency: null,
      probeTimeoutSeconds: 15,
      targetRefreshSeconds: 600,
    });
  });

  it('publishes the disabled sources so the manager stops those protocols, and an empty list when none are saved', () => {
    const settings = settingsFromRows([{ key: 'telegraf.disabled_sources', value: ['ipmi', 'snmp'] }]);

    expect(zoneTelegrafConfigSchema.parse(telegrafAtomFrom(settings, [])).disabledSources).toEqual(['ipmi', 'snmp']);
    expect(telegrafAtomFrom(EMPTY_ZONE_MONITORING_SETTINGS, []).disabledSources).toEqual([]);
  });

  it('keeps the stored sources this version knows and ignores those from a newer hub, as the atom does', () => {
    expect(settingsFromRows([{ key: 'telegraf.disabled_sources', value: ['ipmi', 'wmi'] }]).disabledSources).toEqual([
      'ipmi',
    ]);
    expect(settingsFromRows([{ key: 'telegraf.disabled_sources', value: ['wmi'] }])).toEqual(
      EMPTY_ZONE_MONITORING_SETTINGS,
    );
  });

  it('writes a disabled source list as one row and deletes it once every source is back on', () => {
    const off = settingsToRowChanges({ ...EMPTY_ZONE_MONITORING_SETTINGS, disabledSources: ['ipmi', 'snmp'] });
    const on = settingsToRowChanges(EMPTY_ZONE_MONITORING_SETTINGS);

    expect(off.upserts).toContainEqual({ key: 'telegraf.disabled_sources', value: ['ipmi', 'snmp'] });
    expect(settingsFromRows(off.upserts).disabledSources).toEqual(['ipmi', 'snmp']);
    expect(on.deletes).toContain('telegraf.disabled_sources');
  });

  it('parses an atom naming a source this manager does not know, so a newer hub cannot break the whole config', () => {
    const atom = { ...telegrafAtomFrom(EMPTY_ZONE_MONITORING_SETTINGS, []), disabledSources: ['snmp', 'wmi'] };

    expect(zoneTelegrafConfigSchema.parse(atom).disabledSources).toEqual(['snmp', 'wmi']);
  });

  it('ignores keys it does not know so a newer hub row cannot break an older reader', () => {
    expect(settingsFromRows([{ key: 'telegraf.future_knob', value: 1 }])).toEqual(EMPTY_ZONE_MONITORING_SETTINGS);
  });

  it('falls back to the default for a value of the wrong shape rather than publishing it', () => {
    expect(
      settingsFromRows([
        { key: 'telegraf.ping_count', value: '3' },
        { key: 'telegraf.interval_seconds.icmp', value: 1.5 },
        { key: 'telegraf.addendum', value: 42 },
      ]),
    ).toEqual(EMPTY_ZONE_MONITORING_SETTINGS);
  });
});

describe('checkZoneMonitoringSettings', () => {
  it('saves an empty source list as no row and dedupes a repeated source, so the stored list stays canonical', () => {
    const empty = checkZoneMonitoringSettings({ ...EMPTY_ZONE_MONITORING_SETTINGS, disabledSources: [] });
    const repeated = checkZoneMonitoringSettings({
      ...EMPTY_ZONE_MONITORING_SETTINGS,
      disabledSources: ['snmp', 'ipmi', 'snmp'],
    });

    expect(empty.settings.disabledSources).toBeNull();
    expect(repeated.settings.disabledSources).toEqual(['ipmi', 'snmp']);
  });

  it('saves a whitespace-only addendum as no addendum, so it deletes the row instead of storing blanks', () => {
    const { settings, problems } = checkZoneMonitoringSettings({ ...EMPTY_ZONE_MONITORING_SETTINGS, addendum: '  \n' });
    expect(settings.addendum).toBeNull();
    expect(problems).toEqual([]);
  });

  it('reports every cross-field rule a save breaks, so the hub and admin reject the same inputs', () => {
    const { problems } = checkZoneMonitoringSettings({
      ...EMPTY_ZONE_MONITORING_SETTINGS,
      stateRefreshSeconds: 900,
      probeTimeoutSeconds: 90,
    });
    expect(problems).toEqual([
      'probeTimeoutSeconds (90) must be below scrapeTimeoutSeconds (90)',
      'stateRefreshSeconds (900) must be below stateTtlSeconds (900)',
    ]);
  });
});

describe('telegraf agent and output settings', () => {
  it('stores each one under its own row key', () => {
    expect(ZONE_MONITORING_KEYS).toMatchObject({
      agentIntervalSeconds: 'telegraf.agent.interval_seconds',
      flushIntervalSeconds: 'telegraf.agent.flush_interval_seconds',
      metricBatchSize: 'telegraf.agent.metric_batch_size',
      metricBufferLimit: 'telegraf.agent.metric_buffer_limit',
      remoteWrite: 'telegraf.remote_write',
      ext: 'telegraf.ext',
    });
  });

  it('defaults to the values the zone controller job renders today, so a zone with no rows keeps its telegraf', () => {
    expect([
      TELEGRAF_DEFAULT_AGENT_INTERVAL_SECONDS,
      TELEGRAF_DEFAULT_FLUSH_INTERVAL_SECONDS,
      TELEGRAF_DEFAULT_METRIC_BATCH_SIZE,
      TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT,
    ]).toEqual([30, 30, 1000, 100000]);
    expect(zoneMonitoringResponse(EMPTY_ZONE_MONITORING_SETTINGS).defaults).toMatchObject({
      agentIntervalSeconds: 30,
      flushIntervalSeconds: 30,
      metricBatchSize: 1000,
      metricBufferLimit: 100000,
    });
    expect(telegrafAtomFrom(EMPTY_ZONE_MONITORING_SETTINGS, [])).toMatchObject({
      remoteWrite: null,
      agentIntervalSeconds: null,
      flushIntervalSeconds: null,
      metricBatchSize: null,
      metricBufferLimit: null,
      ext: null,
    });
  });

  it('publishes saved values in the atom fields telegraf-manager parses, with ext as it was saved', () => {
    const settings = settingsFromRows([
      { key: 'telegraf.remote_write', value: 'thanos+clickhouse' },
      { key: 'telegraf.agent.interval_seconds', value: 15 },
      { key: 'telegraf.agent.metric_buffer_limit', value: 50000 },
      { key: 'telegraf.ext', value: { flush_jitter: '5s', made_up: 7, debug: true } },
    ]);
    const atom = zoneTelegrafConfigSchema.parse(telegrafAtomFrom(settings, []));

    expect(atom).toMatchObject({
      remoteWrite: 'thanos+clickhouse',
      agentIntervalSeconds: 15,
      flushIntervalSeconds: null,
      metricBatchSize: null,
      metricBufferLimit: 50000,
      ext: { flush_jitter: '5s', made_up: 7, debug: true },
    });
  });

  it('round-trips the remote write and ext through rows', () => {
    const settings = {
      ...EMPTY_ZONE_MONITORING_SETTINGS,
      remoteWrite: 'clickhouse' as const,
      ext: { quiet: true },
    };
    const { upserts } = settingsToRowChanges(settings);

    expect(upserts).toEqual([
      { key: 'telegraf.remote_write', value: 'clickhouse' },
      { key: 'telegraf.ext', value: { quiet: true } },
    ]);
    expect(settingsFromRows(upserts)).toEqual(settings);
  });

  it('skips a remote write mode it does not know and an ext value that is not a string, number or boolean', () => {
    const settings = settingsFromRows([
      { key: 'telegraf.remote_write', value: 'kafka' },
      { key: 'telegraf.ext', value: { nested: { a: 1 }, kept: 'x' } },
    ]);

    expect(settings.remoteWrite).toBeNull();
    expect(settings.ext).toEqual({ kept: 'x' });
    expect(settingsFromRows([{ key: 'telegraf.ext', value: { nested: { a: 1 } } }]).ext).toBeNull();
    expect(settingsFromRows([{ key: 'telegraf.ext', value: 'oops' }]).ext).toBeNull();
  });

  it('saves an empty ext as no row and refuses a batch above the buffer limit when the zone sets both', () => {
    const { settings, problems } = checkZoneMonitoringSettings({
      ...EMPTY_ZONE_MONITORING_SETTINGS,
      ext: {},
      metricBatchSize: 2000,
      metricBufferLimit: 1000,
    });

    expect(settings.ext).toBeNull();
    expect(problems).toEqual(['metricBatchSize (2000) must not be above metricBufferLimit (1000)']);
    expect(checkZoneMonitoringSettings({ ...EMPTY_ZONE_MONITORING_SETTINGS, metricBufferLimit: 500 }).problems).toEqual(
      [],
    );
    expect(
      checkZoneMonitoringSettings({ ...EMPTY_ZONE_MONITORING_SETTINGS, metricBatchSize: 99_000 }).problems,
    ).toEqual([]);
  });
});
