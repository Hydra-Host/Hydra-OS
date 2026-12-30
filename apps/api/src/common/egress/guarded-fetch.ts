import type { LookupAddress } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import type { LookupFunction } from 'node:net';
import * as zlib from 'node:zlib';
import { getErrorMessage } from 'src/common/error-utils';
import { checkEgressUrl, connectHostname, type EgressBlockReason, type EgressPolicy } from './egress-policy';

export interface GuardedFetchRequestRules {
  /** Refuses a response with no JSON content type. */
  requireJson: boolean;
  /** Off drops the `Authorization` header of the caller. A cookie never leaves the hub. */
  forwardAuthorization: boolean;
  /** Hands a 3xx response to the caller, with no body, instead of refusing it. The caller sends the next hop through this fetch again. */
  returnRedirects?: boolean;
}

export interface GuardedFetchLimits {
  connectTimeoutMs: number;
  totalTimeoutMs: number;
  maxResponseBytes: number;
}

export const GUARDED_FETCH_LIMITS: GuardedFetchLimits = {
  connectTimeoutMs: 3_000,
  totalTimeoutMs: 8_000,
  maxResponseBytes: 256 * 1024,
};

export type GuardedFetchResolver = (hostname: string) => Promise<LookupAddress[]>;

export interface GuardedFetchOptions {
  policy: EgressPolicy;
  limits?: GuardedFetchLimits;
  /** Both address families in one answer. The connection uses this answer and no second one. */
  resolve?: GuardedFetchResolver;
}

export type FetchInput = Parameters<typeof fetch>[0];
export type FetchInit = Parameters<typeof fetch>[1];

export type GuardedFetch = (rules: GuardedFetchRequestRules, input: FetchInput, init?: FetchInit) => Promise<Response>;

/** One message for each failure, so text that reaches a caller cannot tell them apart. `reason` and `detail` are for the hub log. */
export class GuardedFetchError extends Error {
  constructor(
    readonly reason: EgressBlockReason,
    readonly detail: string,
  ) {
    super('The outbound request failed');
    this.name = 'GuardedFetchError';
  }
}

const NEVER_FORWARDED_HEADERS = new Set([
  'cookie',
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'accept-encoding',
  'proxy-authorization',
]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const DROPPED_RESPONSE_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'set-cookie']);

// the media type only: a parameter such as `x=json` on another type is no JSON
const JSON_MEDIA_TYPE = /^\s*application\/([\w.-]+\+)?json\s*(;|$)/;

const defaultResolve: GuardedFetchResolver = (hostname) => dnsLookup(hostname, { all: true });

/** The URL text of a fetch input: the one text that the URL rules check and that a refusal line names. */
export function rawUrlOf(input: FetchInput): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function requestHeaders(request: Request, rules: GuardedFetchRequestRules, bodyLength: number | undefined) {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    if (NEVER_FORWARDED_HEADERS.has(name)) return;
    if (!rules.forwardAuthorization && name === 'authorization') return;
    headers[name] = value;
  });
  headers['accept-encoding'] = 'identity';
  if (bodyLength !== undefined) headers['content-length'] = String(bodyLength);
  return headers;
}

function decodeBody(raw: Buffer, contentEncoding: string, maxOutputLength: number): Buffer {
  try {
    switch (contentEncoding) {
      case '':
      case 'identity':
        return raw;
      case 'gzip':
      case 'x-gzip':
        return zlib.gunzipSync(raw, { maxOutputLength });
      case 'deflate':
        return zlib.inflateSync(raw, { maxOutputLength });
      case 'br':
        return zlib.brotliDecompressSync(raw, { maxOutputLength });
      default:
        throw new GuardedFetchError('content-encoding', `content encoding ${contentEncoding}`);
    }
  } catch (error) {
    if (error instanceof GuardedFetchError) throw error;
    throw new GuardedFetchError('content-encoding', `the body does not decode: ${getErrorMessage(error)}`);
  }
}

function toWebResponse(res: http.IncomingMessage, body: Buffer): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) {
    if (value === undefined || DROPPED_RESPONSE_HEADERS.has(name)) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  const status = res.statusCode ?? 0;
  return new Response(NULL_BODY_STATUSES.has(status) ? null : new Uint8Array(body), {
    status,
    statusText: res.statusMessage ?? '',
    headers,
  });
}

/** A fetch for a URL that a caller of the API chose: no redirect, and a connection only to the addresses that it checked. */
export function createGuardedFetch(options: GuardedFetchOptions): GuardedFetch {
  const { policy } = options;
  const limits = options.limits ?? GUARDED_FETCH_LIMITS;
  const resolve = options.resolve ?? defaultResolve;

  return async (rules, input, init) => {
    const check = checkEgressUrl(policy, rawUrlOf(input));
    if ('reason' in check) throw new GuardedFetchError(check.reason, check.detail);
    const { url, exempt } = check;

    let request: Request;
    let body: Buffer | undefined;
    try {
      request = new Request(input, init);
      body = request.body === null ? undefined : Buffer.from(await request.arrayBuffer());
    } catch (error) {
      throw new GuardedFetchError('invalid-url', `the request does not build: ${getErrorMessage(error)}`);
    }

    // net calls this at connect time, so the check and the connection read one DNS answer
    const checkedLookup: LookupFunction = (hostname, lookupOptions, callback) => {
      resolve(hostname).then(
        (addresses) => {
          const first = addresses[0];
          if (!first) return callback(new GuardedFetchError('dns', 'the host has no address'), []);
          let denied: LookupAddress | undefined;
          try {
            denied = exempt ? undefined : addresses.find(({ address }) => policy.isDeniedAddress(address));
          } catch (error) {
            return callback(
              new GuardedFetchError('address', `the address check failed: ${getErrorMessage(error)}`),
              [],
            );
          }
          if (denied) return callback(new GuardedFetchError('address', `the host resolves to ${denied.address}`), []);
          if (lookupOptions.all) return callback(null, addresses);
          return callback(null, first.address, first.family);
        },
        (error: unknown) => callback(new GuardedFetchError('dns', getErrorMessage(error)), []),
      );
    };

    return new Promise<Response>((resolvePromise, reject) => {
      let settled = false;
      const secure = url.protocol === 'https:';

      const req = (secure ? https : http).request({
        protocol: url.protocol,
        hostname: connectHostname(url),
        port: url.port === '' ? undefined : Number(url.port),
        path: url.pathname + url.search,
        method: request.method,
        headers: requestHeaders(request, rules, body?.length),
        // a pooled socket would carry a request to an address that this request did not check
        agent: false,
        lookup: checkedLookup,
        // NODE_TLS_REJECT_UNAUTHORIZED must not turn the certificate check off for a URL that a caller chose
        rejectUnauthorized: !policy.allowAll,
      });

      const settle = (complete: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(totalTimer);
        request.signal.removeEventListener('abort', onAbort);
        complete();
      };
      const fail = (reason: EgressBlockReason, detail: string): void => {
        settle(() => reject(new GuardedFetchError(reason, detail)));
        req.destroy();
      };
      const onAbort = (): void => fail('aborted', 'the caller aborted the request');

      const connectTimer = setTimeout(
        () => fail('connect-timeout', `no connection after ${limits.connectTimeoutMs} ms`),
        limits.connectTimeoutMs,
      );
      const totalTimer = setTimeout(
        () => fail('timeout', `no complete response after ${limits.totalTimeoutMs} ms`),
        limits.totalTimeoutMs,
      );
      if (request.signal.aborted) onAbort();
      else request.signal.addEventListener('abort', onAbort, { once: true });

      req.on('socket', (socket) => {
        socket.once(secure ? 'secureConnect' : 'connect', () => {
          clearTimeout(connectTimer);
          const remote = socket.remoteAddress;
          if (!exempt && (remote === undefined || policy.isDeniedAddress(remote))) {
            fail('address', `the connection reached ${remote ?? 'no address'}`);
          }
        });
      });

      req.on('error', (error) => {
        if (error instanceof GuardedFetchError) settle(() => reject(error));
        else fail('transport', getErrorMessage(error));
      });

      req.on('response', (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          if (!rules.returnRedirects) return fail('redirect', `status ${status}`);
          const redirect = toWebResponse(res, Buffer.alloc(0));
          settle(() => resolvePromise(redirect));
          return req.destroy();
        }
        const contentType = (res.headers['content-type'] ?? '').toLowerCase();
        if (rules.requireJson && !JSON_MEDIA_TYPE.test(contentType)) {
          return fail('content-type', `content type ${contentType || 'missing'}`);
        }
        if (Number(res.headers['content-length'] ?? 0) > limits.maxResponseBytes) {
          return fail('too-large', `the body is larger than ${limits.maxResponseBytes} bytes`);
        }

        const chunks: Buffer[] = [];
        let received = 0;
        res.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > limits.maxResponseBytes) {
            return fail('too-large', `the body is larger than ${limits.maxResponseBytes} bytes`);
          }
          chunks.push(chunk);
        });
        res.on('error', (error) => fail('transport', getErrorMessage(error)));
        res.on('aborted', () => fail('transport', 'the response ended early'));
        res.on('end', () => {
          try {
            const encoding = (res.headers['content-encoding'] ?? '').toLowerCase();
            const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
            chunks.length = 0;
            const decoded = decodeBody(raw, encoding, limits.maxResponseBytes);
            const response = toWebResponse(res, decoded);
            settle(() => resolvePromise(response));
          } catch (error) {
            if (error instanceof GuardedFetchError) fail(error.reason, error.detail);
            else fail('transport', getErrorMessage(error));
          }
        });
      });

      req.end(body);
    });
  };
}
