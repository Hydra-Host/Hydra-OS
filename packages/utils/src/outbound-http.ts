import { getErrorMessage } from './error';
import { isRecord } from './type-guards';

export const DEFAULT_ACCEPT = 'application/json, text/plain, */*';

/** The transport failures that can pass: a call that failed with one of them may be made again. */
export const TRANSIENT_TRANSPORT_CODES: ReadonlySet<string> = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET']);

// fetch has its own names for a peer that closed the socket and for a connect that timed out.
const FETCH_FAILURES = new Map<string, { code: string; message?: string }>([
  ['UND_ERR_SOCKET', { code: 'ECONNRESET', message: 'socket hang up' }],
  ['UND_ERR_CONNECT_TIMEOUT', { code: 'ETIMEDOUT' }],
]);

export interface OutboundRequest {
  method?: string;
  headers?: HeadersInit;
  body?: string | FormData;
  timeoutMs: number;
}

export interface OutboundResponse {
  status: number;
  data: unknown;
}

/** What the upstream answered before the call failed. A body that did not arrive whole leaves `data` unset. */
export interface OutboundAnswer {
  status: number;
  data?: unknown;
  headers?: Headers;
}

/** A call with no 2xx answer: `response` is set once the upstream has answered, `code` names a transport failure. */
export class OutboundRequestError extends Error {
  readonly code?: string;
  readonly response?: OutboundAnswer;

  constructor(message: string, code?: string, response?: OutboundAnswer) {
    super(message);
    this.name = 'OutboundRequestError';
    this.code = code;
    this.response = response;
  }
}

export function joinUrl(baseUrl: string, path: string | undefined): string {
  if (!path) return baseUrl;
  return `${baseUrl.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

/** `encodeURIComponent` that also escapes `!'()*`, which leaves only the unreserved characters of RFC 3986. */
export function encodeRfc3986(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** JSON when the text parses, otherwise the text itself: an upstream that answers in plain text is not an error. */
export function parseJsonLeniently(text: string): unknown {
  if (text === '') return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The message of a transport error. A connect that tried several addresses carries one error for each. */
export function transportErrorMessage(error: unknown): string {
  if (!isRecord(error) || (typeof error.message === 'string' && error.message !== '')) return getErrorMessage(error);
  const attempts: unknown[] = Array.isArray(error.errors) ? error.errors : [];
  return attempts
    .map((attempt) => getErrorMessage(attempt))
    .filter(Boolean)
    .join('; ');
}

/** A transport error under its errno code. A code of fetch's own goes under the errno code that callers test. */
export function transportFailure(error: unknown, response?: OutboundAnswer): OutboundRequestError {
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
  const known = code === undefined ? undefined : FETCH_FAILURES.get(code);
  return new OutboundRequestError(known?.message ?? transportErrorMessage(error), known?.code ?? code, response);
}

/** Why a `fetch` rejected: it says "fetch failed" and keeps the reason, with its errno code, as the cause. */
export function fetchFailure(error: unknown): OutboundRequestError {
  const reason = error instanceof Error && error.cause !== undefined ? error.cause : error;
  const failure = transportFailure(reason);
  return failure.message === '' ? new OutboundRequestError(getErrorMessage(error), failure.code) : failure;
}

export function deadlineFailure(timeoutMs: number): OutboundRequestError {
  return new OutboundRequestError(`timeout of ${timeoutMs}ms exceeded`, 'ECONNABORTED');
}

/** The failure of an answer whose body broke off, with the status that came before it. */
export function abortedBodyFailure(response: OutboundAnswer): OutboundRequestError {
  return new OutboundRequestError('stream has been aborted', 'ERR_BAD_RESPONSE', response);
}

/** Throws for a target that is not http or https, before any connection is made. */
export function requireHttpTarget(target: URL): void {
  if (target.protocol === 'http:' || target.protocol === 'https:') return;
  throw new OutboundRequestError(`Unsupported protocol ${target.protocol}`, 'ERR_BAD_REQUEST');
}

function isDeadline(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

// One `fetch` under a deadline for the whole exchange. Resolves on a 2xx; another answer or a transport failure
// rejects with an `OutboundRequestError`, and a request that cannot be sent rejects with the error that says why.
export async function requestJson(url: string | URL, request: OutboundRequest): Promise<OutboundResponse> {
  requireHttpTarget(new URL(url));
  const headers = new Headers(request.headers);
  if (!headers.has('accept')) headers.set('accept', DEFAULT_ACCEPT);

  let response: Response;
  try {
    response = await fetch(url, {
      method: request.method,
      headers,
      body: request.body,
      signal: AbortSignal.timeout(request.timeoutMs),
    });
  } catch (error) {
    if (isDeadline(error)) throw deadlineFailure(request.timeoutMs);
    // With no cause fetch refused to send the request, and its message can quote the URL with the credentials in it.
    if (!(error instanceof Error) || !isRecord(error.cause)) throw error;
    throw fetchFailure(error);
  }

  const answer = { status: response.status, headers: response.headers };
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw isDeadline(error) ? deadlineFailure(request.timeoutMs) : abortedBodyFailure(answer);
  }

  const data = parseJsonLeniently(text);
  if (!response.ok) {
    throw new OutboundRequestError(`Request failed with status code ${response.status}`, undefined, {
      ...answer,
      data,
    });
  }
  return { status: response.status, data };
}
