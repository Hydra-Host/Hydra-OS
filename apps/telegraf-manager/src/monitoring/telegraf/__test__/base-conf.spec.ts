import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ZoneTelegrafConfig } from '@repo/monitoring-common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadTelegrafManagerConfig } from '../../../config/telegraf-manager.config';
import { logError, logInfo, logWarning } from '../../../logger';
import { BaseConfWriter, renderBaseConf, type BaseConfIdentity } from '../base-conf';
import { allowedSeriesNames } from '../telegraf-config-renderer.service';
import { TelegrafConfigWriterService } from '../telegraf-config-writer.service';

vi.mock('../../../logger', () => ({ logError: vi.fn(), logInfo: vi.fn(), logWarning: vi.fn(), logDebug: vi.fn() }));

const IDENTITY: BaseConfIdentity = {
  zoneId: 'zone-7',
  hostname: 'bridge-a.internal',
  bridgeNodeName: 'bridge-a',
  thanosConfigured: true,
  clickhouseConfigured: true,
  agentDefaults: {
    agentIntervalSeconds: 30,
    flushIntervalSeconds: 30,
    metricBatchSize: 1000,
    metricBufferLimit: 100000,
  },
};

const OWNS_BASE = {
  TELEGRAF_MANAGER_OWNS_BASE: 'true',
  ZONE_ID: 'zone-7',
  TELEGRAF_HOSTNAME: 'bridge-a.internal',
  BRIDGE_NODE_NAME: 'bridge-a',
  THANOS_CONFIGURED: 'true',
  CLICKHOUSE_CONFIGURED: 'true',
};

const ZONE: ZoneTelegrafConfig = {
  intervalsSeconds: {
    icmp: null,
    chassis_status: null,
    sensors: null,
    health: null,
    inventory: null,
    pdu_snmp: null,
    cdu: null,
  },
  scrapeTimeoutSeconds: null,
  snmpTimeoutSeconds: null,
  pingCount: null,
  addendum: null,
  pausedDeviceIds: [],
};

const TODAY_AGENT_AND_INPUTS = `
[agent]
  interval            = "30s"
  round_interval      = true
  flush_interval      = "30s"
  metric_batch_size   = 1000
  metric_buffer_limit = 100000
  omit_hostname       = true

[[inputs.internal]]
  collect_memstats = false
  [inputs.internal.tags]
    hostname = "bridge-a.internal"

[[inputs.x509_cert]]
  sources              = ["https://127.0.0.1:443"]
  timeout              = "10s"
  interval             = "1h"
  insecure_skip_verify = true
  exclude_root_certs   = true
  fieldinclude         = ["expiry", "enddate"]
  taginclude           = ["source", "common_name", "zone_id", "bridge"]
  [inputs.x509_cert.tags]
    zone_id = "zone-7"
    bridge  = "bridge-a"
`;

const TODAY_THANOS = `
[[outputs.http]]
  url          = "\${REMOTE_WRITE_URL}"
  username     = "\${REMOTE_WRITE_USERNAME}"
  password     = "\${REMOTE_WRITE_PASSWORD}"
  data_format  = "prometheusremotewrite"
  [outputs.http.headers]
    Content-Type     = "application/x-protobuf"
    Content-Encoding = "snappy"
`;

const TODAY_CLICKHOUSE = `
[[outputs.http]]
  alias                     = "clickhouse"
  url                       = "\${CLICKHOUSE_REMOTE_WRITE_URL}"
  username                  = "\${CLICKHOUSE_REMOTE_WRITE_USERNAME}"
  password                  = "\${CLICKHOUSE_REMOTE_WRITE_PASSWORD}"
  data_format               = "prometheusremotewrite"
  tls_ca                    = "/local/hydra-ca.pem"
  non_retryable_statuscodes = [400, 401, 411, 413]
  [outputs.http.headers]
    Content-Type     = "application/x-protobuf"
    Content-Encoding = "snappy"
`;

function settingLines(text: string): string[] {
  return text.split('\n').filter((line) => line.trim() !== '' && !line.trimStart().startsWith('#'));
}

describe('renderBaseConf', () => {
  it('matches the telegraf.conf the deploy renders today at the thanos default, line for line', () => {
    const { content, outputs } = renderBaseConf(IDENTITY, null);
    expect(outputs).toEqual(['thanos']);
    expect(settingLines(content)).toEqual(settingLines(TODAY_AGENT_AND_INPUTS + TODAY_THANOS));
  });

  it('matches today at thanos+clickhouse, with the clickhouse alias and the hydra ca', () => {
    const { content } = renderBaseConf(IDENTITY, { ...ZONE, remoteWrite: 'thanos+clickhouse' });
    expect(settingLines(content)).toEqual(settingLines(TODAY_AGENT_AND_INPUTS + TODAY_THANOS + TODAY_CLICKHOUSE));
  });

  it('matches today at clickhouse', () => {
    const { content } = renderBaseConf(IDENTITY, { ...ZONE, remoteWrite: 'clickhouse' });
    expect(settingLines(content)).toEqual(settingLines(TODAY_AGENT_AND_INPUTS + TODAY_CLICKHOUSE));
  });

  it('holds no credential, only the env references telegraf expands', () => {
    const { content } = renderBaseConf(IDENTITY, { ...ZONE, remoteWrite: 'thanos+clickhouse' });
    for (const line of content.split('\n').filter((entry) => /username|password|url /.test(entry))) {
      expect(line).toMatch(/= "\$\{[A-Z_]+\}"$/);
    }
  });

  it('leaves out an output whose credentials the deploy did not render', () => {
    const { outputs, errors, warnings } = renderBaseConf(
      { ...IDENTITY, clickhouseConfigured: false },
      { ...ZONE, remoteWrite: 'thanos+clickhouse' },
    );
    expect(outputs).toEqual(['thanos']);
    expect(errors).toEqual([]);
    expect(warnings).toEqual(['remote write thanos+clickhouse: clickhouse has no credentials, not rendering it']);
  });

  it('falls back to thanos and reports it when the chosen output is not configured', () => {
    const { outputs, errors, content } = renderBaseConf(
      { ...IDENTITY, clickhouseConfigured: false },
      { ...ZONE, remoteWrite: 'clickhouse' },
    );
    expect(outputs).toEqual(['thanos']);
    expect(errors[0]).toContain('sending to thanos instead');
    expect(content).toContain('${REMOTE_WRITE_URL}');
  });

  it('falls back to clickhouse when only clickhouse is configured', () => {
    const { outputs, errors } = renderBaseConf({ ...IDENTITY, thanosConfigured: false }, null);
    expect(outputs).toEqual(['clickhouse']);
    expect(errors[0]).toContain('sending to clickhouse instead');
  });

  it('keeps telegraf running on a discard output when no output is configured', () => {
    const { outputs, errors, content } = renderBaseConf(
      { ...IDENTITY, thanosConfigured: false, clickhouseConfigured: false },
      null,
    );
    expect(outputs).toEqual(['discard']);
    expect(errors[0]).toContain('discards every metric');
    expect(content).toContain('[[outputs.discard]]');
    expect(content).not.toContain('[[outputs.http]]');
  });

  it('uses the default and warns on a remote write mode it does not know', () => {
    const { outputs, warnings } = renderBaseConf(IDENTITY, { ...ZONE, remoteWrite: 'kafka' });
    expect(outputs).toEqual(['thanos']);
    expect(warnings[0]).toContain('"kafka"');
  });

  it('takes the agent settings from the zone', () => {
    const { content } = renderBaseConf(IDENTITY, {
      ...ZONE,
      agentIntervalSeconds: 15,
      flushIntervalSeconds: 20,
      metricBatchSize: 500,
      metricBufferLimit: 50000,
    });
    expect(content).toContain('  interval            = "15s"\n');
    expect(content).toContain('  flush_interval      = "20s"\n');
    expect(content).toContain('  metric_batch_size   = 500\n');
    expect(content).toContain('  metric_buffer_limit = 50000\n');
  });

  it('renders the known ext keys into the agent table and skips unknown keys and bad values', () => {
    const { content, warnings } = renderBaseConf(IDENTITY, {
      ...ZONE,
      ext: { flush_jitter: '1m30s', debug: true, quiet: 'yes', made_up: 1, collection_jitter: 'soon' },
    });
    const agent = content.slice(0, content.indexOf('[[inputs.internal]]'));
    expect(agent).toContain('  debug = true\n');
    expect(agent).toContain('  flush_jitter = "1m30s"\n');
    expect(agent).not.toContain('quiet');
    expect(agent).not.toContain('made_up');
    expect(agent).not.toContain('collection_jitter');
    expect(warnings).toHaveLength(3);
  });

  it.each(['constructor', 'toString', 'hasOwnProperty'])('skips the inherited object key %s as an unknown ext key', (key) => {
    const { content, warnings } = renderBaseConf(IDENTITY, { ...ZONE, ext: { [key]: '5s' } });
    expect(content.slice(0, content.indexOf('[[inputs.internal]]'))).not.toContain(key);
    expect(warnings).toEqual([`ignoring unknown ext key ${JSON.stringify(key)}`]);
  });

  it('escapes the identity values it writes into tag strings', () => {
    const { content } = renderBaseConf({ ...IDENTITY, bridgeNodeName: 'a"b' }, null);
    expect(content).toContain('bridge  = "a\\"b"');
  });
});

describe('the series gate', () => {
  it('lets the x509_cert series of base.conf through, also with no devices', () => {
    expect(allowedSeriesNames([])).toEqual(expect.arrayContaining(['x509_cert_enddate', 'x509_cert_expiry']));
  });
});

describe('BaseConfWriter', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'base-conf-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes base.conf at once and again only when the zone config changes it', async () => {
    const path = join(dir, 'base.conf');
    let zone: ZoneTelegrafConfig | null = null;
    const writer = new BaseConfWriter({ ...IDENTITY, path }, 0, () => zone);

    expect(await writer.sync()).toBe(true);
    expect(await readFile(path, 'utf8')).toContain('interval            = "30s"');
    expect(await writer.sync()).toBe(false);

    zone = { ...ZONE, agentIntervalSeconds: 10 };
    expect(await writer.sync()).toBe(true);
    expect(await readFile(path, 'utf8')).toContain('interval            = "10s"');
  });

  it('logs a problem when it appears, when it clears and when it comes back, not while it stays', async () => {
    let zone: ZoneTelegrafConfig | null = { ...ZONE, remoteWrite: 'clickhouse', ext: { made_up: 1 } };
    const writer = new BaseConfWriter(
      { ...IDENTITY, clickhouseConfigured: false, path: join(dir, 'base.conf') },
      0,
      () => zone,
    );
    vi.mocked(logError).mockClear();
    vi.mocked(logWarning).mockClear();
    vi.mocked(logInfo).mockClear();

    await writer.sync();
    zone = { ...ZONE, remoteWrite: 'clickhouse', ext: { made_up: 1, other: 2 } };
    await writer.sync();
    zone = { ...ZONE, remoteWrite: 'clickhouse' };
    await writer.sync();
    zone = { ...ZONE, remoteWrite: 'clickhouse', ext: { made_up: 1 } };
    await writer.sync();

    expect(vi.mocked(logError).mock.calls.map(([message]) => message)).toEqual([
      'remote write clickhouse has no configured output, sending to thanos instead',
    ]);
    expect(vi.mocked(logWarning).mock.calls.map(([message]) => message)).toEqual([
      'ignoring unknown ext key "made_up"',
      'ignoring unknown ext key "other"',
      'ignoring unknown ext key "made_up"',
    ]);
    expect(
      vi
        .mocked(logInfo)
        .mock.calls.map(([message]) => message)
        .filter((m) => m.includes('cleared')),
    ).toEqual([
      'base.conf problem cleared: ignoring unknown ext key "made_up"',
      'base.conf problem cleared: ignoring unknown ext key "other"',
    ]);
  });

  it('is written by the owned.conf writer before the target registry is primed', async () => {
    const path = join(dir, 'base.conf');
    const base = new BaseConfWriter({ ...IDENTITY, path }, 0, () => null);
    const owned = new TelegrafConfigWriterService(async () => [], {
      outputPath: join(dir, 'owned.conf'),
      fileGid: 0,
      renderConfig: { zctrl_api_url: 'http://127.0.0.1:8080' },
      isReady: () => false,
      beforeTick: async () => void (await base.sync()),
    });

    expect(await owned.tick()).toBe(false);
    expect(await readFile(path, 'utf8')).toContain('[agent]');
    await expect(readFile(join(dir, 'owned.conf'), 'utf8')).rejects.toThrow();
  });
});

describe('loadTelegrafManagerConfig base.conf settings', () => {
  it('leaves base.conf to the deploy unless TELEGRAF_MANAGER_OWNS_BASE is true', () => {
    expect(loadTelegrafManagerConfig({}).base).toBeNull();
    expect(loadTelegrafManagerConfig({ TELEGRAF_MANAGER_OWNS_BASE: 'false' }).base).toBeNull();
  });

  it('reads the identity and the configured outputs when it owns base.conf', () => {
    expect(
      loadTelegrafManagerConfig({
        TELEGRAF_MANAGER_OWNS_BASE: 'true',
        TELEGRAF_BASE_CONF_PATH: '/alloc/data/base.conf',
        ZONE_ID: 'zone-7',
        TELEGRAF_HOSTNAME: 'bridge-a.internal',
        BRIDGE_NODE_NAME: 'bridge-a',
        THANOS_CONFIGURED: 'true',
        CLICKHOUSE_CONFIGURED: 'false',
      }).base,
    ).toEqual({ path: '/alloc/data/base.conf', ...IDENTITY, clickhouseConfigured: false });
  });

  it('refuses to start without the identity or an explicit choice of outputs', () => {
    expect(() => loadTelegrafManagerConfig({ TELEGRAF_MANAGER_OWNS_BASE: 'true', ZONE_ID: 'zone-7' })).toThrow(
      /TELEGRAF_HOSTNAME, BRIDGE_NODE_NAME, THANOS_CONFIGURED, CLICKHOUSE_CONFIGURED/,
    );
    expect(() => loadTelegrafManagerConfig({ TELEGRAF_MANAGER_OWNS_BASE: 'yes' })).toThrow();
  });
});

describe('agent defaults from env', () => {
  const agentLines = (env: NodeJS.ProcessEnv, zone: ZoneTelegrafConfig | null): string[] => {
    const base = loadTelegrafManagerConfig({ ...OWNS_BASE, ...env }).base;
    if (base === null) throw new Error('the manager must own base.conf here');
    return renderBaseConf(base, zone)
      .content.split('\n\n')[0]
      .split('\n')
      .filter((line) => /^ {2}(interval|flush_interval|metric_batch_size|metric_buffer_limit) /.test(line));
  };

  const ENV = {
    TELEGRAF_DEFAULT_AGENT_INTERVAL_SECONDS: '15',
    TELEGRAF_DEFAULT_FLUSH_INTERVAL_SECONDS: '20',
    TELEGRAF_DEFAULT_METRIC_BATCH_SIZE: '500',
    TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT: '50000',
  };

  it('uses the built-in defaults when no env var is set', () => {
    expect(agentLines({}, null)).toEqual([
      '  interval            = "30s"',
      '  flush_interval      = "30s"',
      '  metric_batch_size   = 1000',
      '  metric_buffer_limit = 100000',
    ]);
  });

  it('takes an env var over the built-in default', () => {
    expect(agentLines(ENV, null)).toEqual([
      '  interval            = "15s"',
      '  flush_interval      = "20s"',
      '  metric_batch_size   = 500',
      '  metric_buffer_limit = 50000',
    ]);
  });

  it('takes the zone setting over the env var', () => {
    expect(
      agentLines(ENV, {
        ...ZONE,
        agentIntervalSeconds: 10,
        flushIntervalSeconds: 12,
        metricBatchSize: 200,
        metricBufferLimit: 20000,
      }),
    ).toEqual([
      '  interval            = "10s"',
      '  flush_interval      = "12s"',
      '  metric_batch_size   = 200',
      '  metric_buffer_limit = 20000',
    ]);
  });

  it('reads an empty env var as not set', () => {
    expect(
      agentLines(
        {
          TELEGRAF_DEFAULT_AGENT_INTERVAL_SECONDS: '',
          TELEGRAF_DEFAULT_FLUSH_INTERVAL_SECONDS: '',
          TELEGRAF_DEFAULT_METRIC_BATCH_SIZE: '',
          TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT: '',
        },
        null,
      ),
    ).toEqual(agentLines({}, null));
  });

  it.each([
    ['TELEGRAF_DEFAULT_AGENT_INTERVAL_SECONDS', '0'],
    ['TELEGRAF_DEFAULT_AGENT_INTERVAL_SECONDS', '3601'],
    ['TELEGRAF_DEFAULT_FLUSH_INTERVAL_SECONDS', '2.5'],
    ['TELEGRAF_DEFAULT_METRIC_BATCH_SIZE', '100001'],
    ['TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT', '99'],
    ['TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT', 'lots'],
  ])('refuses to start with %s=%s and names the variable', (name, value) => {
    expect(() => loadTelegrafManagerConfig({ [name]: value })).toThrow(name);
  });

  it('refuses to start when the batch default is above the buffer default', () => {
    expect(() =>
      loadTelegrafManagerConfig({
        ...OWNS_BASE,
        TELEGRAF_DEFAULT_METRIC_BATCH_SIZE: '5000',
        TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT: '4000',
      }),
    ).toThrow(
      'TELEGRAF_DEFAULT_METRIC_BATCH_SIZE (5000) must not be above TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT (4000)',
    );
  });

  it('uses the buffer limit as the batch when the zone batch is above it, and reports it', () => {
    const base = loadTelegrafManagerConfig({ ...OWNS_BASE, ...ENV }).base;
    if (base === null) throw new Error('the manager must own base.conf here');
    const rendered = renderBaseConf(base, { ...ZONE, metricBatchSize: 60000 });

    expect(rendered.content).toContain('  metric_batch_size   = 50000\n');
    expect(rendered.errors).toContain('metric_batch_size 60000 is above metric_buffer_limit 50000, using 50000');
  });
});
