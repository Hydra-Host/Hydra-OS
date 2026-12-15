import { HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { hostOf, isRecord, isSandbox, sleep } from '@repo/utils';
import { encodeRfc3986, OutboundRequestError, requestJson, TRANSIENT_TRANSPORT_CODES } from '@repo/utils/outbound-http';
import { LoggerService } from 'src/logger/logger.service';
import { z, ZodError } from 'zod';
import { SandboxOutboundBlockedException } from './errors/sandbox-outbound-blocked.exception';

type QueryParams = Record<string, unknown>;

interface ApiRequest<T> {
  method?: string;
  url?: string;
  /** Sent as JSON; a string goes out as it is. */
  data?: unknown;
  params?: QueryParams;
  headers?: Record<string, string>;
  schema: T;
  retryNonIdempotent?: boolean;
}

const ABSOLUTE_URL = /^([a-z][a-z\d+\-.]*:)?\/\//i;

// An array repeats its key and a nested object takes brackets: the query format of the upstream APIs.
function queryPairs(key: string, value: unknown): string[] {
  if (value === undefined) return [];
  if (Array.isArray(value)) return value.flatMap((item: unknown) => queryPairs(key, item));
  if (value instanceof Date) return [`${encodeRfc3986(key)}=${encodeRfc3986(value.toISOString())}`];
  if (isRecord(value)) return Object.entries(value).flatMap(([name, item]) => queryPairs(`${key}[${name}]`, item));
  return [`${encodeRfc3986(key)}=${encodeRfc3986(value === null ? '' : String(value))}`];
}

function serializeQuery(params: QueryParams): string {
  return Object.entries(params)
    .flatMap(([key, value]) => queryPairs(key, value))
    .join('&');
}

function joinUrl(baseUrl: string, path: string | undefined): string {
  if (!path) return baseUrl;
  if (ABSOLUTE_URL.test(path)) return path;
  return `${baseUrl.replace(/\/?\/$/, '')}/${path.replace(/^\/+/, '')}`;
}

@Injectable()
export class BaseApiClient {
  protected baseUrl: string;
  protected headers: Record<string, string>;
  protected params?: QueryParams;
  protected readonly configService: ConfigService;
  constructor(protected readonly logger: LoggerService) {}

  private static readonly REQUEST_TIMEOUT = 15_000;
  private static readonly MAX_RETRIES = 5;
  private static readonly RETRY_BACKOFF_MS = 1_000;
  private static readonly MAX_BACKOFF_MS = 30_000;

  private static readonly NON_IDEMPOTENT_METHODS = new Set(['POST', 'PATCH']);
  private static readonly WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH']);

  private get className(): string {
    return this.constructor.name;
  }

  private isRetryable(error: unknown, method: string | undefined, retryNonIdempotent: boolean): boolean {
    if (!(error instanceof OutboundRequestError)) return false;
    const status = error.response?.status;
    const transient =
      (error.code !== undefined && TRANSIENT_TRANSPORT_CODES.has(error.code)) ||
      status === 429 ||
      status === 502 ||
      status === 503 ||
      status === 504;
    if (!transient) return false;
    const normalized = (method ?? 'GET').toUpperCase();
    if (BaseApiClient.NON_IDEMPOTENT_METHODS.has(normalized) && !retryNonIdempotent) return false;
    return true;
  }

  protected static backoffDelayMs(attempt: number): number {
    return Math.min(BaseApiClient.RETRY_BACKOFF_MS * Math.pow(2, attempt - 1), BaseApiClient.MAX_BACKOFF_MS);
  }

  protected async request<T extends z.ZodType<any, any>>(config: ApiRequest<T>): Promise<z.infer<T>> {
    const { method, url, schema, params, data, headers, retryNonIdempotent = false } = config;
    if (isSandbox(process.env)) throw new SandboxOutboundBlockedException(hostOf(this.baseUrl));
    const startTime = Date.now();
    this.logger.log(`[REQUEST] {${url}, ${method}} → ${this.baseUrl}`);

    let lastError: unknown;
    for (let attempt = 1; attempt <= BaseApiClient.MAX_RETRIES; attempt++) {
      try {
        const response = await requestJson(this.targetUrl(url, { ...this.params, ...params }), {
          method,
          headers: this.requestHeaders(method, headers, data),
          body: BaseApiClient.encodeBody(data),
          timeoutMs: BaseApiClient.REQUEST_TIMEOUT,
        });

        this.logger.debug(
          `[RESPONSE] {${url}, ${method}, ${response.status}} bytes=${JSON.stringify(response.data)?.length ?? 0}`,
        );
        const result = schema.parse(response.data);
        this.logger.log(`Response {${url}, ${method}, ${response.status}} +${Date.now() - startTime}ms`);
        return result;
      } catch (error) {
        lastError = error;
        if (attempt < BaseApiClient.MAX_RETRIES && this.isRetryable(error, method, retryNonIdempotent)) {
          const delay = BaseApiClient.backoffDelayMs(attempt);
          this.logger.warn(
            `Request {${url}, ${method}} failed (attempt ${attempt}/${BaseApiClient.MAX_RETRIES}), retrying in ${delay}ms`,
          );
          await sleep(delay);
          continue;
        }
        break;
      }
    }

    this.logRequestError(lastError);
    return this.returnHttpException(lastError);
  }

  private targetUrl(path: string | undefined, params: QueryParams): string {
    const target = new URL(joinUrl(this.baseUrl, path));
    const query = serializeQuery(params);
    if (query) target.search += `${target.search ? '&' : '?'}${query}`;
    target.hash = '';
    return target.href;
  }

  private requestHeaders(
    method: string | undefined,
    headers: Record<string, string> | undefined,
    data: unknown,
  ): Headers {
    const merged = new Headers(this.headers);
    for (const [name, value] of Object.entries(headers ?? {})) merged.set(name, value);
    if (merged.has('content-type')) return merged;
    if (data !== undefined && data !== null && typeof data !== 'string') {
      merged.set('content-type', 'application/json');
    } else if (BaseApiClient.WRITE_METHODS.has((method ?? 'GET').toUpperCase())) {
      // A write that names no type has always gone out as a form, so the upstream APIs keep seeing that.
      merged.set('content-type', 'application/x-www-form-urlencoded');
    }
    return merged;
  }

  private static encodeBody(data: unknown): string | undefined {
    if (data === undefined || data === null) return undefined;
    return typeof data === 'string' ? data : JSON.stringify(data);
  }

  private logRequestError(error: unknown) {
    if (error instanceof ZodError) {
      this.logger.error(`${this.className} response failed Zod validation: \n${this.formatZodErrors(error)}`);
    } else if (error instanceof OutboundRequestError) {
      if (error.response) {
        // never log the raw upstream body — it can carry secrets/PII; surface only status + a known scalar message
        const { data } = error.response;
        const detail = isRecord(data) && isRecord(data.error) ? data.error.message : undefined;
        this.logger.error(
          `${this.className} request failed: status=${error.response.status}` +
            (typeof detail === 'string' ? ` message=${detail}` : ''),
        );
      } else {
        this.logger.error(
          `${this.className} request failed: No response received (${error.code ?? 'unknown'}) → ${error.message ?? ''}`,
        );
      }
    } else if (error instanceof Error) {
      this.logger.error(`${this.className} request failed: ${error.message}`);
    } else {
      this.logger.error(`${this.className} request failed: An unknown error occurred`);
    }
  }

  private returnHttpException(error: unknown): never {
    if (error instanceof OutboundRequestError && error.response) {
      if (error.response.status === 404) {
        throw new NotFoundException('Requested resource not found in external service');
      }
      throw new HttpException(
        `${this.className} request failed with status ${error.response.status}`,
        error.response.status,
      );
    }
    throw new HttpException('Unable to fetch data from external service', HttpStatus.INTERNAL_SERVER_ERROR);
  }

  private formatZodErrors(error: ZodError) {
    return error.issues
      .map((issue) => {
        const path = issue.path.join('.');
        let log = `[${path}]: message: ${issue.message}`;
        if (issue.code === 'invalid_type') {
          log += ` expected: ${issue.expected} received: ${issue.received}`;
        }
        return log;
      })
      .join('\n');
  }
}
