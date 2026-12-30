import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { gunzip, inflate, type ZlibOptions } from 'node:zlib';

import type { PrometheusFetcher } from './prometheus.service';

export const MAX_BODY_BYTES = 64 * 1024 * 1024;

type Decoder = (input: Buffer, options: ZlibOptions, callback: (error: Error | null, result: Buffer) => void) => void;

const DECODERS: ReadonlyMap<string, Decoder> = new Map([
  ['gzip', gunzip],
  ['x-gzip', gunzip],
  ['deflate', inflate],
]);

function parseContentEncoding(header: string | undefined): string[] {
  if (header === undefined) return [];
  return header
    .split(',')
    .map((coding) => coding.trim().toLowerCase())
    .filter((coding) => coding !== '' && coding !== 'identity');
}

function decodeWith(decoder: Decoder, input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    decoder(input, { maxOutputLength: MAX_BODY_BYTES }, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

async function decodeBody(raw: Buffer, codings: readonly string[]): Promise<string> {
  if (raw.length === 0) return '';
  let body = raw;
  for (const coding of [...codings].reverse()) {
    const decoder = DECODERS.get(coding);
    if (!decoder) throw new Error(`Unsupported content-encoding: ${coding}`);
    body = await decodeWith(decoder, body);
  }
  return body.toString('utf8');
}

function readRaw(response: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const error = new Error(`Response body exceeds ${MAX_BODY_BYTES} bytes`);
        reject(error);
        response.destroy(error);
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => resolve(Buffer.concat(chunks)));
    response.on('error', reject);
    response.on('aborted', () => reject(new Error('Response aborted')));
  });
}

function withIdentityEncoding(headers: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'accept-encoding') result[name] = value;
  }
  result['accept-encoding'] = 'identity';
  return result;
}

async function requestWithoutAutoDecode(
  url: string,
  init: { method: 'GET' | 'POST'; body?: Uint8Array; headers?: Record<string, string>; signal: AbortSignal },
): Promise<{ status: number; text: () => Promise<string> }> {
  const target = new URL(url);
  if (target.username !== '' || target.password !== '') throw new Error('Request URL must not include credentials');
  const send = target.protocol === 'https:' ? httpsRequest : target.protocol === 'http:' ? httpRequest : null;
  if (!send) throw new Error(`Unsupported protocol: ${target.protocol}`);

  const headers = withIdentityEncoding(init.headers ?? {});
  if (init.body) headers['content-length'] = String(init.body.byteLength);

  try {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = send(target, { method: init.method, headers, signal: init.signal }, resolve);
      req.on('error', reject);
      req.end(init.body);
    });

    const codings = parseContentEncoding(response.headers['content-encoding']);
    const hasNoBody =
      response.statusCode === 204 || response.statusCode === 304 || response.headers['content-length'] === '0';
    const unsupported = hasNoBody ? undefined : codings.find((coding) => !DECODERS.has(coding));
    if (unsupported !== undefined) {
      response.destroy();
      throw new Error(`Unsupported content-encoding: ${unsupported}`);
    }

    const raw = await readRaw(response);
    return {
      status: response.statusCode ?? 0,
      text: () => decodeBody(raw, codings),
    };
  } catch (error) {
    // A torn-down request reports the timeout rather than a generic abort.
    if (init.signal.aborted) throw init.signal.reason;
    throw error;
  }
}

export function createHttpPrometheusFetcher(): PrometheusFetcher {
  return {
    async get(url: string, timeoutSeconds: number) {
      return requestWithoutAutoDecode(url, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutSeconds * 1000),
      });
    },
    async post(url: string, body: Uint8Array, headers: Record<string, string>, timeoutSeconds: number) {
      return requestWithoutAutoDecode(url, {
        method: 'POST',
        body,
        headers,
        signal: AbortSignal.timeout(timeoutSeconds * 1000),
      });
    },
  };
}
