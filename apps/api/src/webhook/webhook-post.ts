import {
  abortedBodyFailure,
  deadlineFailure,
  DEFAULT_ACCEPT,
  OutboundRequestError,
  parseJsonLeniently,
  requireHttpTarget,
  transportFailure,
} from '@repo/utils/outbound-http';
import * as http from 'http';
import * as https from 'https';
import { pipeline, Transform, type Readable, type TransformCallback } from 'stream';
import * as zlib from 'zlib';

const ACCEPT_ENCODING = 'gzip, compress, deflate, br';

// A sync flush as the finishing flush accepts a compressed body that ends without its trailer.
const ZLIB_OPTIONS = { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH };
const BROTLI_OPTIONS = {
  flush: zlib.constants.BROTLI_OPERATION_FLUSH,
  finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
};
const ZSTD_OPTIONS = { flush: zlib.constants.ZSTD_e_flush, finishFlush: zlib.constants.ZSTD_e_flush };

export interface WebhookPostRequest {
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  maxResponseBytes: number;
  /** Carries an https delivery: it pins the connection to the address that passed the SSRF check. */
  httpsAgent: https.Agent;
}

export interface WebhookPostResponse {
  status: number;
  statusText: string;
  data: unknown;
}

// Some servers send a raw deflate stream as `deflate`: it gets the zlib header that the decoder needs.
class ZlibHeaderPrefix extends Transform {
  private started = false;

  _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    if (!this.started && chunk.length > 0) {
      this.started = true;
      if (chunk[0] !== 0x78) this.push(Buffer.from([0x78, 0x9c]));
    }
    callback(null, chunk);
  }
}

function decodersFor(contentEncoding: string): Transform[] {
  switch (contentEncoding) {
    case 'gzip':
    case 'x-gzip':
    case 'compress':
    case 'x-compress':
      return [zlib.createUnzip(ZLIB_OPTIONS)];
    case 'deflate':
      return [new ZlibHeaderPrefix(), zlib.createUnzip(ZLIB_OPTIONS)];
    case 'br':
      return [zlib.createBrotliDecompress(BROTLI_OPTIONS)];
    case 'zstd':
      return [zlib.createZstdDecompress(ZSTD_OPTIONS)];
    default:
      return [];
  }
}

function decodeSafely(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

// Credentials in the endpoint URL go out as Basic authentication.
function basicAuthOf(target: URL): string | undefined {
  if (!target.username && !target.password) return undefined;
  return `${decodeSafely(target.username)}:${decodeSafely(target.password)}`;
}

/** POSTs one delivery and follows no redirect. Resolves on any status; a transport failure rejects with `OutboundRequestError`. */
export function postWebhook(endpoint: string, request: WebhookPostRequest): Promise<WebhookPostResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(endpoint);
    requireHttpTarget(target);
    const secure = target.protocol === 'https:';

    const body = Buffer.from(request.body, 'utf8');
    let settled = false;

    const req = (secure ? https : http).request(
      {
        protocol: target.protocol,
        hostname: target.hostname.startsWith('[') ? target.hostname.slice(1, -1) : target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: 'POST',
        auth: basicAuthOf(target),
        agent: secure ? request.httpsAgent : undefined,
        headers: {
          Accept: DEFAULT_ACCEPT,
          ...request.headers,
          'Content-Length': body.length,
          'Accept-Encoding': ACCEPT_ENCODING,
        },
      },
      (res) => {
        clearTimeout(headTimer);
        const status = res.statusCode ?? 0;
        const answered = { status };
        const contentEncoding = status === 204 ? '' : (res.headers['content-encoding'] ?? '').toLowerCase();
        const decoders = decodersFor(contentEncoding);
        if (decoders.length > 0) pipeline([res, ...decoders], () => undefined);
        const decoded: Readable = decoders.at(-1) ?? res;

        const chunks: Buffer[] = [];
        let received = 0;
        decoded.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          received += chunk.length;
          if (received > request.maxResponseBytes) {
            // Settle first: destroying the response emits `aborted`, which must not name the failure.
            abort(
              new OutboundRequestError(
                `maxContentLength size of ${request.maxResponseBytes} exceeded`,
                'ERR_BAD_RESPONSE',
              ),
            );
            decoded.destroy();
          }
        });
        // An endpoint that closes mid-body: the plain response emits `aborted`, a decoder reports the same as an error.
        decoded.on('aborted', () => fail(abortedBodyFailure(answered)));
        decoded.on('error', (error) => fail(transportFailure(error, answered)));
        decoded.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const data = parseJsonLeniently(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
          settle(() => resolve({ status, statusText: res.statusMessage ?? '', data }));
        });
      },
    );

    const onTimeout = (): void => abort(deadlineFailure(request.timeoutMs));
    // The socket timeout starts once the connection is up, so a second timer bounds the wait for the response head.
    const headTimer = setTimeout(onTimeout, request.timeoutMs);

    const settle = (complete: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(headTimer);
      complete();
    };
    const fail = (error: OutboundRequestError): void => settle(() => reject(error));
    const abort = (error: OutboundRequestError): void => {
      fail(error);
      req.destroy();
    };

    req.setTimeout(request.timeoutMs, onTimeout);
    req.on('error', (error) => fail(transportFailure(error)));
    req.end(body);
  });
}
