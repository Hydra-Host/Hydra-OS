import { AwsClient } from 'aws4fetch';

import { isIpv4 } from './ipv4';
import { encodeRfc3986, fetchFailure } from './outbound-http';
import { sleep } from './sleep';
import { isRecord } from './type-guards';

const MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 100;
const THROTTLED_RETRY_BASE_MS = 500;
const THROTTLED_STATUS = 429;
const MAX_WAIT_OVER_BACKOFF_MS = 5000;

// What the AWS SDK retried, which this store replaced: its transient statuses and errors, then its throttling errors.
const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);
const TRANSIENT_ERROR_CODES = new Set(['TimeoutError', 'RequestTimeout', 'RequestTimeoutException']);
const TRANSIENT_ERRNO_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
]);
const THROTTLING_ERROR_CODES = new Set([
  'BandwidthLimitExceeded',
  'EC2ThrottledException',
  'LimitExceededException',
  'PriorRequestNotComplete',
  'ProvisionedThroughputExceededException',
  'RequestLimitExceeded',
  'RequestThrottled',
  'RequestThrottledException',
  'SlowDown',
  'ThrottledException',
  'Throttling',
  'ThrottlingException',
  'TooManyRequestsException',
  'TransactionInProgressException',
]);

const BUCKET_HOST_LABEL = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

export interface S3ObjectStoreConfig {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

interface FailedAttempt {
  error: Error;
  /** Base of the wait before another attempt. Absent when another attempt would fail the same way. */
  retryBaseMs?: number;
  /** The wait that the store asked for in `Retry-After`, 0 when it named none. */
  retryAfterMs: number;
}

/** The address the AWS SDK gives an object: the bucket as a host label where it can be one, else as a path segment. */
export function s3ObjectUrl(endpoint: string, bucket: string, key: string): string {
  const base = new URL(endpoint);
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw new Error(`Custom endpoint \`${base.href}\` was not a valid URI`);
  }
  const keyPath = key.split('/').map(encodeRfc3986).join('/');
  const hostIsAddress = isIpv4(base.hostname) || base.hostname.startsWith('[');
  const bucketInHost = !hostIsAddress && BUCKET_HOST_LABEL.test(bucket);
  const url = bucketInHost
    ? `${base.protocol}//${bucket}.${base.host}${base.pathname === '/' ? '' : base.pathname}/${keyPath}`
    : `${base.protocol}//${base.host}${base.pathname.replace(/\/?$/, '/')}${encodeRfc3986(bucket)}/${keyPath}`;
  // fetch resolves `.` and `..` path segments, so a key with one would be written under another key.
  if (new URL(url).href !== url) throw new Error(`Object key ${key} has a segment that a URL cannot carry`);
  return url;
}

function xmlText(xml: string, tag: string): string | undefined {
  const text = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1];
  return text?.replace(
    /&(?:(lt|gt|quot|apos|amp)|#(\d+)|#x([0-9a-fA-F]+));/g,
    (_entity, name: string | undefined, decimal: string | undefined, hex: string | undefined) => {
      if (name === 'lt') return '<';
      if (name === 'gt') return '>';
      if (name === 'quot') return '"';
      if (name === 'apos') return "'";
      if (name === 'amp') return '&';
      const codePoint = decimal !== undefined ? Number(decimal) : parseInt(hex ?? '', 16);
      return String.fromCodePoint(codePoint);
    },
  );
}

// BodyInit and crypto.subtle accept an ArrayBuffer. A Uint8Array view of a shared buffer is not that type.
function fetchBody(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', fetchBody(bytes));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function retryAfterMs(headers: Headers): number {
  const value = headers.get('retry-after') ?? '';
  const wait = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(wait) ? 0 : wait;
}

function failedAnswer(status: number, answer: string, headers: Headers): FailedAttempt {
  const code = xmlText(answer, 'Code');
  const failure = {
    error: new Error(xmlText(answer, 'Message') || code || `HTTP ${status}`),
    retryAfterMs: retryAfterMs(headers),
  };
  if (status === THROTTLED_STATUS || (code !== undefined && THROTTLING_ERROR_CODES.has(code))) {
    return { ...failure, retryBaseMs: THROTTLED_RETRY_BASE_MS };
  }
  const transient = TRANSIENT_STATUSES.has(status) || (code !== undefined && TRANSIENT_ERROR_CODES.has(code));
  return { ...failure, retryBaseMs: transient ? RETRY_BASE_MS : undefined };
}

function isFailedAttempt(value: unknown): value is FailedAttempt {
  return isRecord(value) && value.error instanceof Error && typeof value.retryAfterMs === 'number';
}

/** Writes and reads objects in one bucket of an S3-compatible store. SigV4 goes through aws4fetch so the hub closure stays free of `@aws-sdk/client-s3`. */
export class S3ObjectStore {
  private readonly signer: AwsClient;

  constructor(private readonly config: S3ObjectStoreConfig) {
    this.signer = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      service: 's3',
      region: 'auto',
      retries: 0,
    });
  }

  /** Makes up to three attempts when the store or the network fails in a way that can pass; throws the last failure. */
  async putObject(key: string, body: string | Uint8Array, contentType: string): Promise<void> {
    const url = s3ObjectUrl(this.config.endpoint, this.config.bucket, key);
    const payload = typeof body === 'string' ? new TextEncoder().encode(body) : body;
    const headers = {
      'Content-Type': contentType,
      'X-Amz-Content-Sha256': await sha256Hex(payload),
    };
    await this.withRetries(() => this.attemptPut(url, headers, payload));
  }

  /** The object bytes, or null when the key is missing. Same retry rule as `putObject`. */
  async getObject(key: string): Promise<Uint8Array | null> {
    const url = s3ObjectUrl(this.config.endpoint, this.config.bucket, key);
    return this.withRetries(() => this.attemptGet(url));
  }

  private async withRetries<T>(run: () => Promise<FailedAttempt | T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const outcome = await run();
      if (!isFailedAttempt(outcome)) return outcome;
      if (attempt === MAX_ATTEMPTS || outcome.retryBaseMs === undefined) throw outcome.error;
      const backoff = Math.floor(Math.random() * outcome.retryBaseMs * 2 ** (attempt - 1));
      // The SDK waited as long as the store asked, up to five seconds over its own backoff.
      await sleep(Math.max(backoff, Math.min(outcome.retryAfterMs, backoff + MAX_WAIT_OVER_BACKOFF_MS)));
    }
  }

  private async attemptPut(
    url: string,
    headers: Record<string, string>,
    body: Uint8Array,
  ): Promise<FailedAttempt | undefined> {
    let response: Response;
    let answer: string;
    try {
      // A redirect names a host that the signature does not cover, so it is a failure, as it was for the SDK.
      response = await this.signer.fetch(url, {
        method: 'PUT',
        headers,
        body: fetchBody(body),
        redirect: 'manual',
        aws: { allHeaders: true },
      });
      answer = await response.text();
    } catch (error) {
      return this.transportFailure(error);
    }
    // S3 can fail after it sent a success status; the SDK read such an answer as a 503.
    const status = response.ok && answer.endsWith('</Error>') ? 503 : response.status;
    return status >= 200 && status < 300 ? undefined : failedAnswer(status, answer, response.headers);
  }

  private async attemptGet(url: string): Promise<FailedAttempt | Uint8Array | null> {
    let response: Response;
    let bytes: Uint8Array;
    try {
      response = await this.signer.fetch(url, {
        method: 'GET',
        redirect: 'manual',
        aws: { allHeaders: true },
      });
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      return this.transportFailure(error);
    }
    const answer = new TextDecoder().decode(bytes);
    if (response.status === 404 || xmlText(answer, 'Code') === 'NoSuchKey') return null;
    const status = response.ok && answer.endsWith('</Error>') ? 503 : response.status;
    return status >= 200 && status < 300 ? bytes : failedAnswer(status, answer, response.headers);
  }

  private transportFailure(error: unknown): FailedAttempt {
    const failure = fetchFailure(error);
    const transient = failure.code !== undefined && TRANSIENT_ERRNO_CODES.has(failure.code);
    return { error: failure, retryBaseMs: transient ? RETRY_BASE_MS : undefined, retryAfterMs: 0 };
  }
}
