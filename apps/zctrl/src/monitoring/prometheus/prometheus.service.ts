import { Inject, Injectable, Optional } from '@nestjs/common';
import { Buffer } from 'node:buffer';
import { lookup as dnsLookup } from 'node:dns/promises';
import { getErrorMessage } from '../../common/error-utils';

import { ContextLogger } from '../../logger/logger.service';
import { discoverIpv4Interfaces } from '../../zctrl-network/self-network';

import { PROMETHEUS_TARGET_POLICY, type PrometheusTargetPolicy } from './prometheus-target-policy';
import {
  parsePrometheusText,
  type PrometheusParseOptions,
  type PrometheusParsedSeries,
} from './prometheus-text-parser';
import { Label, Sample, TimeSeries, WriteRequest } from './protobuf-utils';
import { firstBlockedAddress } from './remote-write-ssrf';
import { isRefusedScrapeTargetIpv4 } from './scrape-target-ranges';

export { parsePrometheusText, type PrometheusParseOptions, type PrometheusParsedSeries };

export class PrometheusMonitoringError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PrometheusMonitoringError';
  }
}

export interface PrometheusMonitoringLogger {
  debug(message: string, context?: { jobId?: string }): Promise<void>;
  info(message: string, context?: { jobId?: string }): Promise<void>;
  error(message: string, context?: { jobId?: string }): Promise<void>;
}

export const PROMETHEUS_LOGGER = Symbol('PROMETHEUS_LOGGER');
export const PROMETHEUS_FETCH = Symbol('PROMETHEUS_FETCH');
export const PROMETHEUS_SNAPPY = Symbol('PROMETHEUS_SNAPPY');
export const PROMETHEUS_DNS_LOOKUP = Symbol('PROMETHEUS_DNS_LOOKUP');
export const PROMETHEUS_SELF_ADDRESSES = Symbol('PROMETHEUS_SELF_ADDRESSES');

export interface PrometheusScrapeOptions {
  targetIp: string;
  port: number;
  metricsPath: string;
  protocol?: string;
  timeout?: number;
}

export interface PrometheusScrapeAndPushOptions {
  targetIp: string;
  port: number;
  metricsPath: string;
  protocol: string;
  timeout: number;
  remoteWriteUrl: string;
  remoteWriteUsername?: string | null;
  remoteWritePassword?: string | null;
  hostName?: string | null;
  metricInclude?: string[];
  metricExclude?: string[];
  filterMetric?: string;
  filterValue?: number | null;
  filterLabels?: string[];
  dropSeriesWhere?: ReadonlyArray<{ label: string; value: string }>;
  dropLabels?: readonly string[];
}

export interface PrometheusPushResult {
  result: 'success' | 'partial' | 'failure';
  metrics_pushed: number;
  metrics_failed?: number;
  error?: string;
  host_name: string;
}

export interface PrometheusFetcher {
  get(url: string, timeoutSeconds: number): Promise<{ status: number; text: () => Promise<string> }>;
  post(
    url: string,
    body: Uint8Array,
    headers: Record<string, string>,
    timeoutSeconds: number,
  ): Promise<{ status: number; text: () => Promise<string> }>;
}

export interface SnappyCompressor {
  compress(input: Uint8Array): Uint8Array;
}

export type DnsLookup = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export type SelfAddressSource = () => Iterable<string>;

const DEFAULT_SELF_ADDRESSES: SelfAddressSource = () => discoverIpv4Interfaces().map((iface) => iface.ip);

const DEFAULT_DNS_LOOKUP: DnsLookup = async (hostname) => {
  return dnsLookup(hostname, { all: true });
};

const BATCH_SIZE = 5000;

@Injectable()
export class PrometheusMonitoringService {
  private readonly logger: PrometheusMonitoringLogger;
  private readonly fetcher: PrometheusFetcher | null;
  private readonly snappy: SnappyCompressor | null;
  private readonly dnsLookup: DnsLookup;
  private readonly targetPolicy: PrometheusTargetPolicy | null;
  private readonly selfAddresses: SelfAddressSource;

  constructor(
    logger: ContextLogger,
    @Optional() @Inject(PROMETHEUS_FETCH) fetcher?: PrometheusFetcher,
    @Optional() @Inject(PROMETHEUS_SNAPPY) snappy?: SnappyCompressor,
    @Optional() @Inject(PROMETHEUS_DNS_LOOKUP) dnsLookupOverride?: DnsLookup,
    @Optional() @Inject(PROMETHEUS_TARGET_POLICY) targetPolicy?: PrometheusTargetPolicy,
    @Optional() @Inject(PROMETHEUS_SELF_ADDRESSES) selfAddresses?: SelfAddressSource,
  ) {
    this.logger = logger;
    this.fetcher = fetcher ?? null;
    this.snappy = snappy ?? null;
    this.dnsLookup = dnsLookupOverride ?? DEFAULT_DNS_LOOKUP;
    this.targetPolicy = targetPolicy ?? null;
    this.selfAddresses = selfAddresses ?? DEFAULT_SELF_ADDRESSES;
  }

  private isRefusedTarget(targetIp: string): boolean {
    if (isRefusedScrapeTargetIpv4(targetIp)) return true;
    try {
      for (const own of this.selfAddresses()) {
        if (own === targetIp) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  jobId = '';

  async scrapeMetrics(opts: PrometheusScrapeOptions): Promise<string> {
    if (this.isRefusedTarget(opts.targetIp)) {
      throw new PrometheusMonitoringError('target_ip is not an allowed scrape target');
    }
    const protocol = opts.protocol ?? 'http';
    const timeout = opts.timeout ?? 15;
    const url = `${protocol}://${opts.targetIp}:${opts.port}${opts.metricsPath}`;
    if (!this.fetcher) {
      throw new PrometheusMonitoringError('Prometheus fetcher not configured');
    }

    if (!this.targetPolicy || !(await this.targetPolicy.isAllowed(opts.targetIp, this.jobId))) {
      throw new PrometheusMonitoringError('target_ip is not a device address of this zone');
    }

    await this.logger.info(`Scraping Prometheus metrics from ${url}`, { jobId: this.jobId });

    let response;
    try {
      response = await this.fetcher.get(url, timeout);
    } catch (error) {
      const message = `Connection error scraping ${url}: ${getErrorMessage(error)}`;
      await this.logger.error(message, { jobId: this.jobId });
      throw new PrometheusMonitoringError(message);
    }

    try {
      if (response.status !== 200) {
        const body = await response.text();
        const message = `Prometheus endpoint returned HTTP ${response.status}`;
        await this.logger.error(`${message}: ${body.slice(0, 200)}`, { jobId: this.jobId });
        throw new PrometheusMonitoringError(message);
      }

      const text = await response.text();
      await this.logger.debug(
        `Prometheus scrape successful - ${text.length} bytes from ${opts.targetIp}:${opts.port}`,
        { jobId: this.jobId },
      );
      return text;
    } catch (error) {
      if (error instanceof PrometheusMonitoringError) throw error;
      const message = `Unexpected error scraping ${url}: ${getErrorMessage(error)}`;
      await this.logger.error(message, { jobId: this.jobId });
      throw new PrometheusMonitoringError(message);
    }
  }

  async verifyRemoteWriteTarget(url: string): Promise<void> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return;
    }
    const rawHost = parsed.hostname;
    if (!rawHost) return;
    const hostname = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    if (!hostname) return;

    let resolved: Array<{ address: string; family: number }>;
    try {
      resolved = await this.dnsLookup(hostname);
    } catch (error) {
      throw new PrometheusMonitoringError(
        `Cannot resolve remote_write_url hostname ${hostname}: ${getErrorMessage(error)}`,
      );
    }

    const blocked = firstBlockedAddress(resolved);
    if (blocked !== null) {
      throw new PrometheusMonitoringError(
        `remote_write_url hostname ${hostname} resolves to private/reserved address ${blocked}`,
      );
    }
  }

  parsePrometheusText(text: string, options: PrometheusParseOptions = {}): PrometheusParsedSeries[] {
    return parsePrometheusText(text, options);
  }

  async scrapeAndPush(opts: PrometheusScrapeAndPushOptions): Promise<PrometheusPushResult> {
    const text = await this.scrapeMetrics({
      targetIp: opts.targetIp,
      port: opts.port,
      metricsPath: opts.metricsPath,
      protocol: opts.protocol,
      timeout: opts.timeout,
    });

    const extraLabels: Record<string, string> = {};
    if (opts.hostName) {
      extraLabels.hostname = opts.hostName;
    }

    const seriesList = parsePrometheusText(text, {
      extraLabels,
      metricInclude: opts.metricInclude,
      metricExclude: opts.metricExclude,
      filterMetric: opts.filterMetric,
      filterValue: opts.filterValue,
      filterLabels: opts.filterLabels,
      dropSeriesWhere: opts.dropSeriesWhere,
      dropLabels: opts.dropLabels,
    });

    if (seriesList.length === 0) {
      await this.logger.info('No metrics parsed from scrape — nothing to push', {
        jobId: this.jobId,
      });
      return {
        result: 'success',
        metrics_pushed: 0,
        host_name: opts.hostName ?? '',
      };
    }

    await this.verifyRemoteWriteTarget(opts.remoteWriteUrl);

    const nowMs = Date.now();
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-protobuf',
      'Content-Encoding': 'snappy',
      'X-Prometheus-Remote-Write-Version': '0.1.0',
    };

    if (opts.remoteWriteUsername && opts.remoteWritePassword) {
      const creds = Buffer.from(`${opts.remoteWriteUsername}:${opts.remoteWritePassword}`).toString('base64');
      headers.Authorization = `Basic ${creds}`;
    }

    if (!this.fetcher) {
      throw new PrometheusMonitoringError('Prometheus fetcher not configured');
    }
    if (!this.snappy) {
      throw new PrometheusMonitoringError('Snappy compressor not configured');
    }

    const total = seriesList.length;
    let pushed = 0;
    const errors: string[] = [];

    for (let batchStart = 0; batchStart < total; batchStart += BATCH_SIZE) {
      const batch = seriesList.slice(batchStart, batchStart + BATCH_SIZE);
      const writeReq = new WriteRequest();

      for (const s of batch) {
        const ts = new TimeSeries();
        const sortedLabelNames = Object.keys(s.labels).sort();
        for (const lname of sortedLabelNames) {
          ts.addLabel(new Label(lname, s.labels[lname]));
        }
        ts.addSample(new Sample(s.value, BigInt(nowMs)));
        writeReq.addTimeseries(ts);
      }

      const protoBytes = writeReq.serializeToString();
      const compressed = this.snappy.compress(protoBytes);

      try {
        const resp = await this.fetcher.post(opts.remoteWriteUrl, compressed, headers, opts.timeout);
        if (resp.status === 200 || resp.status === 204) {
          pushed += batch.length;
        } else {
          const body = await resp.text();
          const errMsg = `Batch ${Math.floor(batchStart / BATCH_SIZE) + 1}: HTTP ${resp.status}`;
          await this.logger.error(`${errMsg}: ${body.slice(0, 200)}`, { jobId: this.jobId });
          errors.push(errMsg);
        }
      } catch (error) {
        const errMsg = `Batch ${Math.floor(batchStart / BATCH_SIZE) + 1}: connection error: ${getErrorMessage(error)}`;
        await this.logger.error(errMsg, { jobId: this.jobId });
        errors.push(errMsg);
      }
    }

    await this.logger.info(
      `Remote write done — ${pushed}/${total} metrics pushed (${errors.length} batch errors) to ${opts.remoteWriteUrl}`,
      { jobId: this.jobId },
    );

    if (errors.length > 0 && pushed === 0) {
      return {
        result: 'failure',
        error: errors.slice(0, 3).join('; '),
        metrics_pushed: 0,
        host_name: opts.hostName ?? '',
      };
    }

    if (errors.length > 0) {
      return {
        result: 'partial',
        error: errors.slice(0, 3).join('; '),
        metrics_pushed: pushed,
        metrics_failed: total - pushed,
        host_name: opts.hostName ?? '',
      };
    }

    return {
      result: 'success',
      metrics_pushed: pushed,
      host_name: opts.hostName ?? '',
    };
  }
}

export function createPrometheusMonitoringService(
  jobId = '',
  logger: ContextLogger = new ContextLogger(),
  fetcher?: PrometheusFetcher,
  snappy?: SnappyCompressor,
  dnsLookupOverride?: DnsLookup,
  targetPolicy?: PrometheusTargetPolicy,
  selfAddresses?: SelfAddressSource,
): PrometheusMonitoringService {
  const svc = new PrometheusMonitoringService(logger, fetcher, snappy, dnsLookupOverride, targetPolicy, selfAddresses);
  svc.jobId = jobId;
  return svc;
}
