import {
  isTelegrafDuration,
  TELEGRAF_DEFAULT_REMOTE_WRITE,
  TELEGRAF_REMOTE_WRITE_MODES,
  type TelegrafExtValue,
  type TelegrafRemoteWrite,
  type ZoneTelegrafConfig,
} from '@repo/monitoring-common';
import { getErrorMessage } from '@repo/utils';

import type { BaseConfSettings } from '../../config/telegraf-manager.config';

import { logError, logInfo, logWarning } from '../../logger';

import { tomlstr, X509_FIELDS } from './telegraf-config-renderer.service';
import { writeConfAtomic } from './write-conf-atomic';

export type BaseConfIdentity = Omit<BaseConfSettings, 'path'>;

export interface RenderedBaseConf {
  readonly content: string;
  readonly outputs: ReadonlyArray<OutputName | 'discard'>;
  readonly warnings: string[];
  readonly errors: string[];
}

type OutputName = 'thanos' | 'clickhouse';

const isDuration = (value: TelegrafExtValue): boolean => typeof value === 'string' && isTelegrafDuration(value);

const EXT_AGENT_KEYS: Readonly<Record<string, (value: TelegrafExtValue) => boolean>> = {
  collection_jitter: isDuration,
  collection_offset: isDuration,
  flush_jitter: isDuration,
  precision: isDuration,
  debug: (value) => typeof value === 'boolean',
  quiet: (value) => typeof value === 'boolean',
};

const OUTPUTS_BY_MODE = {
  thanos: ['thanos'],
  'thanos+clickhouse': ['thanos', 'clickhouse'],
  clickhouse: ['clickhouse'],
} as const satisfies Record<TelegrafRemoteWrite, readonly OutputName[]>;

const THANOS_OUTPUT = `[[outputs.http]]
  url          = "\${REMOTE_WRITE_URL}"
  username     = "\${REMOTE_WRITE_USERNAME}"
  password     = "\${REMOTE_WRITE_PASSWORD}"
  data_format  = "prometheusremotewrite"
  [outputs.http.headers]
    Content-Type     = "application/x-protobuf"
    Content-Encoding = "snappy"
`;

const CLICKHOUSE_OUTPUT = `[[outputs.http]]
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

const DISCARD_OUTPUT = `[[outputs.discard]]
`;

function remoteWriteOf(zone: ZoneTelegrafConfig | null, warnings: string[]): TelegrafRemoteWrite {
  const raw = zone?.remoteWrite ?? null;
  if (raw === null) return TELEGRAF_DEFAULT_REMOTE_WRITE;
  const mode = TELEGRAF_REMOTE_WRITE_MODES.find((known) => known === raw);
  if (mode !== undefined) return mode;
  warnings.push(`unknown remote write ${JSON.stringify(raw)}, using ${TELEGRAF_DEFAULT_REMOTE_WRITE}`);
  return TELEGRAF_DEFAULT_REMOTE_WRITE;
}

function chooseOutputs(
  mode: TelegrafRemoteWrite,
  identity: BaseConfIdentity,
  warnings: string[],
  errors: string[],
): Array<OutputName | 'discard'> {
  const configured = (output: OutputName): boolean =>
    output === 'thanos' ? identity.thanosConfigured : identity.clickhouseConfigured;
  const wanted: readonly OutputName[] = OUTPUTS_BY_MODE[mode];
  const chosen = wanted.filter(configured);
  if (chosen.length > 0) {
    for (const output of wanted.filter((name) => !configured(name))) {
      warnings.push(`remote write ${mode}: ${output} has no credentials, not rendering it`);
    }
    return chosen;
  }
  if (identity.thanosConfigured) {
    errors.push(`remote write ${mode} has no configured output, sending to thanos instead`);
    return ['thanos'];
  }
  if (identity.clickhouseConfigured) {
    errors.push(`remote write ${mode} has no configured output, sending to clickhouse instead`);
    return ['clickhouse'];
  }
  errors.push('no remote write output is configured, telegraf discards every metric');
  return ['discard'];
}

function extLines(ext: Readonly<Record<string, TelegrafExtValue>> | null | undefined, warnings: string[]): string[] {
  const lines: string[] = [];
  const entries = Object.entries(ext ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [key, value] of entries) {
    const valid = Object.hasOwn(EXT_AGENT_KEYS, key) ? EXT_AGENT_KEYS[key] : undefined;
    if (valid === undefined) {
      warnings.push(`ignoring unknown ext key ${JSON.stringify(key)}`);
      continue;
    }
    if (!valid(value)) {
      warnings.push(`ignoring ext ${key}=${JSON.stringify(value)}: not a valid value`);
      continue;
    }
    lines.push(`  ${key} = ${typeof value === 'string' ? `"${tomlstr(value)}"` : String(value)}`);
  }
  return lines;
}

/** Renders base.conf: the agent table, the bridge's own inputs and the remote write outputs. */
export function renderBaseConf(identity: BaseConfIdentity, zone: ZoneTelegrafConfig | null): RenderedBaseConf {
  const warnings: string[] = [];
  const errors: string[] = [];
  const outputs = chooseOutputs(remoteWriteOf(zone, warnings), identity, warnings, errors);
  const defaults = identity.agentDefaults;
  const agentInterval = zone?.agentIntervalSeconds ?? defaults.agentIntervalSeconds;
  const flushInterval = zone?.flushIntervalSeconds ?? defaults.flushIntervalSeconds;
  const bufferLimit = zone?.metricBufferLimit ?? defaults.metricBufferLimit;
  const wantedBatchSize = zone?.metricBatchSize ?? defaults.metricBatchSize;
  const batchSize = Math.min(wantedBatchSize, bufferLimit);
  if (wantedBatchSize > bufferLimit) {
    errors.push(
      `metric_batch_size ${wantedBatchSize} is above metric_buffer_limit ${bufferLimit}, using ${bufferLimit}`,
    );
  }

  const agent = [
    '[agent]',
    `  interval            = "${agentInterval}s"`,
    '  round_interval      = true',
    `  flush_interval      = "${flushInterval}s"`,
    `  metric_batch_size   = ${batchSize}`,
    `  metric_buffer_limit = ${bufferLimit}`,
    '  omit_hostname       = true',
    ...extLines(zone?.ext, warnings),
  ];

  const inputs = `[[inputs.internal]]
  collect_memstats = false
  [inputs.internal.tags]
    hostname = "${tomlstr(identity.hostname)}"

[[inputs.x509_cert]]
  sources              = ["https://127.0.0.1:443"]
  timeout              = "10s"
  interval             = "1h"
  insecure_skip_verify = true
  exclude_root_certs   = true
  fieldinclude         = [${X509_FIELDS.map((field) => `"${field}"`).join(', ')}]
  taginclude           = ["source", "common_name", "zone_id", "bridge"]
  [inputs.x509_cert.tags]
    zone_id = "${tomlstr(identity.zoneId)}"
    bridge  = "${tomlstr(identity.bridgeNodeName)}"
`;

  const outputText = outputs
    .map((output) =>
      output === 'thanos' ? THANOS_OUTPUT : output === 'clickhouse' ? CLICKHOUSE_OUTPUT : DISCARD_OUTPUT,
    )
    .join('\n');

  return { content: `${agent.join('\n')}\n\n${inputs}\n${outputText}`, outputs, warnings, errors };
}

const APP_CLASS_NAME = 'telegraf-base-conf';
const BASE_FILE_MODE = 0o640;

/** Keeps base.conf on disk in step with the zone config. */
export class BaseConfWriter {
  private lastWritten: string | null = null;
  private reported = new Set<string>();

  constructor(
    private readonly settings: BaseConfSettings,
    private readonly fileGid: number,
    private readonly zoneConfig: () => ZoneTelegrafConfig | null,
  ) {}

  /** Writes base.conf when its content changed; returns whether it wrote. */
  async sync(): Promise<boolean> {
    try {
      const rendered = renderBaseConf(this.settings, this.zoneConfig());
      this.report(rendered);
      if (rendered.content === this.lastWritten) return false;
      await writeConfAtomic(this.settings.path, rendered.content, {
        mode: BASE_FILE_MODE,
        gid: this.fileGid,
        context: { appClassName: APP_CLASS_NAME },
      });
      this.lastWritten = rendered.content;
      logInfo(`wrote ${this.settings.path}: outputs=${rendered.outputs.join(',')}`, { appClassName: APP_CLASS_NAME });
      return true;
    } catch (error) {
      logError(`base.conf write failed: ${getErrorMessage(error)}`, { appClassName: APP_CLASS_NAME });
      return false;
    }
  }

  private report(rendered: RenderedBaseConf): void {
    const context = { appClassName: APP_CLASS_NAME };
    const current = new Set([...rendered.errors, ...rendered.warnings]);
    for (const error of rendered.errors) if (!this.reported.has(error)) logError(error, context);
    for (const warning of rendered.warnings) if (!this.reported.has(warning)) logWarning(warning, context);
    for (const problem of this.reported)
      if (!current.has(problem)) logInfo(`base.conf problem cleared: ${problem}`, context);
    this.reported = current;
  }
}
