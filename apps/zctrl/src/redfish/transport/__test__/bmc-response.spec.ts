import { describe, expect, it } from 'vitest';

import { parseBmcBody, requestBmc, toBmcResponse } from '../bmc-response.js';
import type { RedfishRequestParams } from '../requester.js';
import { classifyTransportError, TRANSPORT_FAILURE_CAUSES } from '../transport-error.js';

const PARAMS: RedfishRequestParams = {
  url: 'https://192.0.2.10:443/redfish/v1',
  method: 'GET',
  headers: { Accept: 'application/json' },
  username: 'root',
  password: 'calvin',
  body: null,
  timeoutS: 1,
};

function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

describe('parseBmcBody', () => {
  it('parses JSON of any shape', () => {
    expect(parseBmcBody('{"a":1}')).toEqual({ kind: 'json', value: { a: 1 } });
    expect(parseBmcBody('[1]')).toEqual({ kind: 'json', value: [1] });
  });

  it('keeps text that is not JSON, including an empty body', () => {
    expect(parseBmcBody('<?xml version="1.0"?><a/>')).toEqual({ kind: 'text', text: '<?xml version="1.0"?><a/>' });
    expect(parseBmcBody('')).toEqual({ kind: 'text', text: '' });
  });
});

describe('toBmcResponse', () => {
  it('returns ok with status, headers, body and messages for a 2xx answer', () => {
    const response = toBmcResponse({
      status: 200,
      text: JSON.stringify({ '@Message.ExtendedInfo': [{ MessageId: 'Base.1.8.Success' }] }),
      headers: { etag: 'W/"1"' },
    });
    expect(response).toEqual({
      kind: 'ok',
      status: 200,
      headers: { etag: 'W/"1"' },
      body: { kind: 'json', value: { '@Message.ExtendedInfo': [{ MessageId: 'Base.1.8.Success' }] } },
      messages: [{ MessageId: 'Base.1.8.Success' }],
    });
  });

  it('reads a 2xx body with a top-level error as an httpError', () => {
    const response = toBmcResponse({
      status: 200,
      text: JSON.stringify({ error: { '@Message.ExtendedInfo': [{ MessageId: 'IDRAC.2.9.LIC501' }] } }),
      headers: {},
    });
    expect(response).toMatchObject({
      kind: 'httpError',
      status: 200,
      messageIds: ['IDRAC.2.9.LIC501'],
      messageClass: 'licenseGated',
    });
  });

  it('reads a non-2xx answer as an httpError with its message class', () => {
    expect(
      toBmcResponse({
        status: 404,
        text: JSON.stringify({ error: { '@Message.ExtendedInfo': [{ MessageId: 'Base.1.12.ResourceMissingAtURI' }] } }),
        headers: {},
      }),
    ).toMatchObject({ kind: 'httpError', status: 404, messageClass: 'notFound' });
  });

  it('reads a non-2xx text page as an unclassified httpError', () => {
    expect(toBmcResponse({ status: 502, text: '<html>Bad Gateway</html>', headers: {} })).toEqual({
      kind: 'httpError',
      status: 502,
      headers: {},
      body: { kind: 'text', text: '<html>Bad Gateway</html>' },
      messages: [],
      messageIds: [],
      messageClass: 'unclassified',
    });
  });

  it('keeps a 2xx text body as ok', () => {
    expect(toBmcResponse({ status: 204, text: '', headers: {} })).toMatchObject({
      kind: 'ok',
      status: 204,
      body: { kind: 'text', text: '' },
    });
  });
});

describe('classifyTransportError', () => {
  it.each([
    ['ECONNREFUSED', 'refused'],
    ['ECONNRESET', 'reset'],
    ['EPIPE', 'reset'],
    ['EHOSTUNREACH', 'hostUnreachable'],
    ['ENETUNREACH', 'hostUnreachable'],
    ['EADDRNOTAVAIL', 'hostUnreachable'],
    ['ENOTFOUND', 'dnsFailure'],
    ['EAI_AGAIN', 'dnsFailure'],
    ['EPROTO', 'tls'],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'tls'],
    ['ERR_TLS_CERT_ALTNAME_INVALID', 'tls'],
    ['EACCES', 'unknown'],
  ])('maps code %s to %s', (code, cause) => {
    expect(classifyTransportError(codedError(`boom ${code}`, code)).cause).toBe(cause);
  });

  it('maps a certificate code carried on the cause, with no own code, to tls', () => {
    const error = new TypeError('fetch failed', { cause: codedError('certificate has expired', 'CERT_HAS_EXPIRED') });
    expect(classifyTransportError(error).cause).toBe('tls');
  });

  it('maps TimeoutError and AbortError names to timeout', () => {
    expect(classifyTransportError(new DOMException('The operation timed out', 'TimeoutError')).cause).toBe('timeout');
    expect(classifyTransportError(new DOMException('aborted', 'AbortError')).cause).toBe('timeout');
  });

  it('prefers the nested cause message for the detail', () => {
    const error = Object.assign(new Error('fetch failed', { cause: new Error('connect ECONNREFUSED') }), {
      code: 'ECONNREFUSED',
    });
    expect(classifyTransportError(error)).toEqual({
      cause: 'refused',
      detail: 'connect ECONNREFUSED',
      errorName: 'Error',
    });
  });

  it('classifies a thrown non-error as unknown', () => {
    expect(classifyTransportError('socket gone')).toEqual({
      cause: 'unknown',
      detail: 'socket gone',
      errorName: 'string',
    });
  });

  it('declares the causes in a fixed order', () => {
    expect(TRANSPORT_FAILURE_CAUSES).toEqual([
      'refused',
      'reset',
      'hostUnreachable',
      'dnsFailure',
      'timeout',
      'tls',
      'unknown',
    ]);
  });
});

describe('requestBmc', () => {
  it('returns unreachable with the cause when the requester throws', async () => {
    const response = await requestBmc(
      () => Promise.reject(codedError('connect EHOSTUNREACH 192.0.2.10:443', 'EHOSTUNREACH')),
      PARAMS,
    );
    expect(response).toEqual({
      kind: 'unreachable',
      cause: 'hostUnreachable',
      detail: 'connect EHOSTUNREACH 192.0.2.10:443',
      errorName: 'Error',
    });
  });

  it('passes the params through and classifies the answer', async () => {
    const seen: RedfishRequestParams[] = [];
    const response = await requestBmc((params) => {
      seen.push(params);
      return Promise.resolve({ status: 200, text: '{"Id":"1"}', headers: {} });
    }, PARAMS);
    expect(seen).toEqual([PARAMS]);
    expect(response).toMatchObject({ kind: 'ok', body: { kind: 'json', value: { Id: '1' } } });
  });
});
