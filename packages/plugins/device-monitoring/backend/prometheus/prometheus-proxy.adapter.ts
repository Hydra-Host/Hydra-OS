import { getPluginConfigToken } from '@hydrahost/plugin-sdk';
import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { getErrorMessage, isRecord } from '@repo/utils';
import { joinUrl, OutboundRequestError, requestJson } from '@repo/utils/outbound-http';
import { z } from 'zod';

import { PrometheusResponseSchema, type DeviceMonitoringConfig, type PrometheusResponse } from '../../schemas';
import type { DeviceMonitoringAdapter, PrometheusQueryParams } from './device-monitoring.types';

const DEVICE_MONITORING_CONFIG = getPluginConfigToken('device-monitoring');
const REQUEST_TIMEOUT_MS = 30_000;
const SeriesPayloadSchema = z.object({
  data: z.array(z.record(z.string(), z.unknown())).optional(),
});

// The upstream has always received `:`, `$` and `,` as they are and a space as `+`, unlike URLSearchParams.
function encodeQueryPart(value: string): string {
  return encodeURIComponent(value)
    .replace(/%3A/gi, ':')
    .replace(/%24/g, '$')
    .replace(/%2C/gi, ',')
    .replace(/%20/g, '+');
}

// A list repeats its key with `[]` appended (`match[]` stays `match[]`), and under a key that ends in `{}` it is sent as JSON.
function serializeQuery(params: PrometheusQueryParams): string {
  const pairs: string[] = [];
  const add = (key: string, value: string) => pairs.push(`${encodeQueryPart(key)}=${encodeQueryPart(value)}`);
  for (const [rawKey, value] of Object.entries(params)) {
    const key = rawKey.trim();
    if (value === undefined) continue;
    if (typeof value === 'string') add(key, value);
    else if (key.endsWith('{}')) add(key, JSON.stringify(value));
    else for (const item of value) add(`${key.endsWith('[]') ? key.slice(0, -2) : key}[]`, item);
  }
  return pairs.join('&');
}

function decodeSafely(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

@Injectable()
export class PrometheusProxyAdapter implements DeviceMonitoringAdapter {
  private readonly logger = new Logger(PrometheusProxyAdapter.name);

  constructor(@Inject(DEVICE_MONITORING_CONFIG) private readonly config: DeviceMonitoringConfig) {}

  isConfigured(): boolean {
    return this.config.thanosBaseUrl !== '';
  }

  async proxyPrometheusQuery(prometheusPath: string, queryParams: PrometheusQueryParams): Promise<PrometheusResponse> {
    this.requireConfigured();
    try {
      return PrometheusResponseSchema.parse(await this.get(prometheusPath, queryParams));
    } catch (error) {
      this.throwMappedUpstreamError(error, 'Failed to execute Prometheus query');
    }
  }

  async getAvailableMetricsForDevice(hostnames: readonly string[]): Promise<string[]> {
    this.requireConfigured();
    try {
      const body = await this.get('/series', { 'match[]': `{hostname=~"${hostnames.join('|')}"}` });
      const parsed = SeriesPayloadSchema.safeParse(body);
      const data = parsed.success ? (parsed.data.data ?? []) : [];
      const names = new Set<string>();
      for (const series of data) {
        const name = series.__name__;
        if (typeof name === 'string') names.add(name);
      }
      return [...names].sort();
    } catch (error) {
      if (error instanceof OutboundRequestError && error.response === undefined) {
        this.logger.warn('Metrics service unreachable, returning empty metrics list');
        return [];
      }
      this.throwMappedUpstreamError(error, 'Failed to get available metrics for device');
    }
  }

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException('Device monitoring is not configured');
    }
  }

  private async get(path: string, params: PrometheusQueryParams): Promise<unknown> {
    const target = new URL(joinUrl(this.config.thanosBaseUrl, path));
    let query: string;
    try {
      query = serializeQuery(params);
    } catch (error) {
      // A query that cannot be encoded has always counted as a request that did not complete.
      throw new OutboundRequestError(getErrorMessage(error));
    }
    const headers = new Headers();
    const credentials = this.credentials(target);
    if (credentials !== undefined) {
      headers.set('Authorization', `Basic ${Buffer.from(credentials).toString('base64')}`);
    }
    // fetch refuses a URL that holds credentials; they travel in the header above.
    target.username = '';
    target.password = '';
    target.hash = '';
    if (query !== '') target.search = target.search === '' ? query : `${target.search}&${query}`;

    const response = await requestJson(target, { headers, timeoutMs: REQUEST_TIMEOUT_MS });
    return response.data;
  }

  // The configured username wins; without one, credentials written into the base URL are used.
  private credentials(target: URL): string | undefined {
    if (this.config.thanosUsername !== '') return `${this.config.thanosUsername}:${this.config.thanosPassword}`;
    if (target.username === '' && target.password === '') return undefined;
    return `${decodeSafely(target.username)}:${decodeSafely(target.password)}`;
  }

  private throwMappedUpstreamError(error: unknown, fallback: string): never {
    this.logger.error(getErrorMessage(error));
    const status = error instanceof OutboundRequestError ? error.response?.status : undefined;
    const errorMessage = upstreamErrorMessage(error, fallback);
    if (status !== undefined && status >= 400 && status < 500) {
      throw new BadRequestException(errorMessage);
    }
    throw new InternalServerErrorException(errorMessage);
  }
}

function upstreamErrorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof OutboundRequestError)) return fallback;
  const errorData = error.response?.data;
  if (typeof errorData === 'string' && errorData !== '') return errorData;
  if (!isRecord(errorData)) return fallback;
  if (typeof errorData.error === 'string' && errorData.error !== '') return errorData.error;
  if (typeof errorData.message === 'string' && errorData.message !== '') return errorData.message;
  return fallback;
}
