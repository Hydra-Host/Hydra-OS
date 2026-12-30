import { isRecord } from '@repo/utils';

import { classifyRedfishError, type RedfishErrorClassification } from './message-class.js';
import { bmcMessages, type RedfishMessage } from './message.js';
import type { RedfishHttpResponse, RedfishRequester, RedfishRequestParams } from './requester.js';
import { classifyTransportError, type TransportFailure } from './transport-error.js';

export type BmcHeaders = Readonly<Record<string, string>>;

export type BmcBody =
  | { readonly kind: 'json'; readonly value: unknown }
  | { readonly kind: 'text'; readonly text: string };

export interface BmcAnswer {
  readonly status: number;
  readonly headers: BmcHeaders;
  readonly body: BmcBody;
  readonly messages: readonly RedfishMessage[];
}

export type BmcResponse =
  | ({ readonly kind: 'ok' } & BmcAnswer)
  | ({ readonly kind: 'httpError' } & BmcAnswer & RedfishErrorClassification)
  | ({ readonly kind: 'unreachable' } & TransportFailure);

export function parseBmcBody(text: string): BmcBody {
  try {
    const value: unknown = JSON.parse(text);
    return { kind: 'json', value };
  } catch {
    return { kind: 'text', text };
  }
}

// a body with a top-level error is a failed read even when the BMC serves it with a 2xx status
function isErrorDocument(body: BmcBody): boolean {
  return body.kind === 'json' && isRecord(body.value) && 'error' in body.value;
}

export function toBmcResponse(http: RedfishHttpResponse): BmcResponse {
  const body = parseBmcBody(http.text);
  const answer: BmcAnswer = {
    status: http.status,
    headers: http.headers,
    body,
    messages: body.kind === 'json' ? bmcMessages(body.value) : [],
  };
  if (http.status >= 200 && http.status < 300 && !isErrorDocument(body)) return { kind: 'ok', ...answer };
  const classification: RedfishErrorClassification =
    body.kind === 'json' ? classifyRedfishError(body.value) : { messageIds: [], messageClass: 'unclassified' };
  return { kind: 'httpError', ...answer, ...classification };
}

export async function requestBmc(requester: RedfishRequester, params: RedfishRequestParams): Promise<BmcResponse> {
  let http: RedfishHttpResponse;
  try {
    http = await requester(params);
  } catch (error) {
    return { kind: 'unreachable', ...classifyTransportError(error) };
  }
  return toBmcResponse(http);
}
