import { createHash } from 'node:crypto';

import type { z } from 'zod';

import type {
  capturedRequestBodySchema,
  committedExchangeSchema,
} from '../../../src/redfish/__test__/corpus/capture-fixture.js';
import { allowlistedResponseHeaders, isNeverAllowed } from '../../../src/redfish/__test__/corpus/redaction.js';
import {
  classifyTransportError,
  headerValue,
  parseBmcBody,
  type RedfishHttpResponse,
  type RedfishRequester,
  type RedfishRequestParams,
} from '../../../src/redfish/index.js';

type CapturedRequestBody = z.infer<typeof capturedRequestBodySchema>;
type CapturedPart = Extract<CapturedRequestBody, { kind?: 'digest' }>['parts'][number];
type CommittedExchange = z.infer<typeof committedExchangeSchema>;
type CapturedResponse = CommittedExchange['response'];

const MULTIPART_BOUNDARY = /boundary="?([^";]+)"?/i;
const PART_NAME = /name="([^"]*)"/i;

// src/__test__/golden-transcript.ts exports the same digest but loads vitest, and a capture run has none
function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function multipartParts(body: string, contentType: string): CapturedPart[] {
  const boundary = MULTIPART_BOUNDARY.exec(contentType)?.[1];
  if (boundary === undefined) return [];
  return body
    .split(`--${boundary}`)
    .slice(1)
    .filter((segment) => !segment.startsWith('--'))
    .map((segment) => {
      const split = segment.indexOf('\r\n\r\n');
      const head = split === -1 ? segment : segment.slice(0, split);
      const content = split === -1 ? '' : segment.slice(split + 4).replace(/\r\n$/, '');
      return {
        name: PART_NAME.exec(head)?.[1] ?? '',
        bytes: Buffer.byteLength(content, 'utf8'),
        sha256: sha256(content),
      };
    });
}

export function captureRequestBody(params: RedfishRequestParams): CapturedRequestBody {
  const body = params.body;
  if (body === null) return { kind: 'none' };
  const contentType = headerValue(params.headers, 'content-type') ?? '';
  const digest = (parts: CapturedPart[]): CapturedRequestBody => ({
    kind: 'digest',
    contentType,
    bytes: Buffer.byteLength(body, 'utf8'),
    sha256: sha256(body),
    parts,
  });
  if (/^multipart\//i.test(contentType)) return digest(multipartParts(body, contentType));
  if (/^application\/octet-stream/i.test(contentType)) return digest([]);
  const parsed = parseBmcBody(body);
  return parsed.kind === 'json' ? { kind: 'json', value: parsed.value } : digest([]);
}

function capturedAnswer(http: RedfishHttpResponse): CapturedResponse {
  const body = parseBmcBody(http.text);
  return {
    kind: 'answered',
    status: http.status,
    headers: allowlistedResponseHeaders(http.headers),
    body: body.kind === 'json' ? { kind: 'json', value: body.value } : { kind: 'text', text: body.text },
  };
}

function pathOf(url: string): string {
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

export interface RecordingRequester {
  readonly requester: RedfishRequester;
  readonly exchanges: readonly CommittedExchange[];
}

export function recordingRequester(inner: RedfishRequester): RecordingRequester {
  const exchanges: CommittedExchange[] = [];
  const requester: RedfishRequester = async (params) => {
    const path = pathOf(params.url);
    if (isNeverAllowed(path)) return inner(params);
    const exchange = { method: params.method, path, request: captureRequestBody(params) };
    try {
      const http = await inner(params);
      exchanges.push({ ...exchange, response: capturedAnswer(http) });
      return http;
    } catch (error) {
      exchanges.push({ ...exchange, response: { kind: 'unreachable', cause: classifyTransportError(error).cause } });
      throw error;
    }
  };
  return { requester, exchanges };
}
