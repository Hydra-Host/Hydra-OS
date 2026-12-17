// Proves the Prometheus adapter's request line, headers and error mapping against a stubbed global fetch.
// Every case answers with real Response objects or a fetch rejection and reads back what fetch received.
import { BadRequestException, InternalServerErrorException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { DeviceMonitoringConfig } from '../../../schemas';
import type { PrometheusQueryParams } from '../device-monitoring.types';
import { PrometheusProxyAdapter } from '../prometheus-proxy.adapter';

const BASE_URL = 'http://thanos-query:10902/api/v1';
const SUCCESS = { status: 'success', data: { resultType: 'vector', result: [] } };
const QUERY_FAILED = 'Failed to execute Prometheus query';
const METRICS_FAILED = 'Failed to get available metrics for device';
const UNREACHABLE = 'Metrics service unreachable, returning empty metrics list';

const fetchMock = vi.fn<typeof fetch>();
let errorLog: MockInstance;
let warnLog: MockInstance;

function adapterFor(config: Partial<DeviceMonitoringConfig> = {}): PrometheusProxyAdapter {
  return new PrometheusProxyAdapter({ thanosBaseUrl: BASE_URL, thanosUsername: '', thanosPassword: '', ...config });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function sent() {
  const [input, init] = fetchMock.mock.calls[0] ?? [];
  return { url: String(input), headers: Object.fromEntries(new Headers(init?.headers)), init };
}

function fetchFailure(code: string, message: string): TypeError {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(message), { code }) });
}

function timedOut(): DOMException {
  return new DOMException('The operation was aborted due to timeout', 'TimeoutError');
}

function brokenBody(status: number): Response {
  const body = new ReadableStream({
    start(controller) {
      controller.error(new TypeError('terminated'));
    },
  });
  return new Response(body, { status });
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  errorLog = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  warnLog = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetchMock.mockReset();
});

describe('PrometheusProxyAdapter missing config', () => {
  it('does not throw in the constructor when Thanos env is empty', () => {
    expect(() => adapterFor({ thanosBaseUrl: '' })).not.toThrow();
  });

  it('returns 503 when proxying without a Thanos URL', async () => {
    const adapter = adapterFor({ thanosBaseUrl: '' });

    expect(adapter.isConfigured()).toBe(false);
    await expect(adapter.proxyPrometheusQuery('/query', { query: 'up' })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expect(adapter.getAvailableMetricsForDevice(['a'])).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('PrometheusProxyAdapter auth', () => {
  beforeEach(() => {
    fetchMock.mockImplementation(() => Promise.resolve(json(SUCCESS)));
  });

  it('omits basic auth when the username is empty', async () => {
    await adapterFor().proxyPrometheusQuery('/query', { query: 'up' });

    expect(sent().url).toBe('http://thanos-query:10902/api/v1/query?query=up');
    expect(sent().headers).toEqual({ accept: 'application/json, text/plain, */*' });
  });

  it('sends basic auth when a username is set', async () => {
    const adapter = adapterFor({
      thanosBaseUrl: 'https://thanos.example.test/api/v1',
      thanosUsername: 'thanos',
      thanosPassword: 'secret',
    });

    await adapter.proxyPrometheusQuery('/query', { query: 'up' });

    expect(sent().url).toBe('https://thanos.example.test/api/v1/query?query=up');
    expect(sent().headers).toEqual({
      accept: 'application/json, text/plain, */*',
      authorization: 'Basic dGhhbm9zOnNlY3JldA==',
    });
  });

  it('encodes credentials that are not ASCII as UTF-8, and an empty password as nothing', async () => {
    await adapterFor({ thanosUsername: 'thanos', thanosPassword: 'pässwörd' }).proxyPrometheusQuery('/query', {});
    await adapterFor({ thanosUsername: 'thanos' }).proxyPrometheusQuery('/query', {});

    const authorizations = fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'));
    expect(authorizations).toEqual(['Basic dGhhbm9zOnDDpHNzd8O2cmQ=', 'Basic dGhhbm9zOg==']);
  });

  it('turns credentials in the base URL into basic auth and keeps them out of the URL', async () => {
    const adapter = adapterFor({ thanosBaseUrl: 'https://us%40er:p%3Ass@thanos.example.test/api/v1' });

    await adapter.proxyPrometheusQuery('/query', { query: 'up' });

    expect(sent().url).toBe('https://thanos.example.test/api/v1/query?query=up');
    expect(sent().headers.authorization).toBe('Basic dXNAZXI6cDpzcw==');
  });

  it('prefers the configured username over credentials in the base URL', async () => {
    const adapter = adapterFor({
      thanosBaseUrl: 'https://other:creds@thanos.example.test/api/v1',
      thanosUsername: 'thanos',
      thanosPassword: 'secret',
    });

    await adapter.proxyPrometheusQuery('/query', { query: 'up' });

    expect(sent().url).toBe('https://thanos.example.test/api/v1/query?query=up');
    expect(sent().headers.authorization).toBe('Basic dGhhbm9zOnNlY3JldA==');
  });
});

describe('PrometheusProxyAdapter request', () => {
  beforeEach(() => {
    fetchMock.mockImplementation(() => Promise.resolve(json(SUCCESS)));
  });

  it('sends a GET with no body and a 30 second deadline', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');

    await expect(adapterFor().proxyPrometheusQuery('/query', { query: 'up' })).resolves.toEqual(SUCCESS);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent().init?.method).toBeUndefined();
    expect(sent().init?.body).toBeUndefined();
    expect(timeout).toHaveBeenCalledExactlyOnceWith(30_000);
    expect(sent().init?.signal).toBe(timeout.mock.results[0]?.value);
  });

  it.each<[string, PrometheusQueryParams, string]>([
    ['a plain value', { query: 'up' }, '?query=up'],
    ['no parameter at all', {}, ''],
    ['an undefined parameter', { query: 'up', start: undefined }, '?query=up'],
    ['an empty value', { query: '' }, '?query='],
    ['the brackets of match[]', { 'match[]': 'up' }, '?match%5B%5D=up'],
    [
      'a selector with braces, quotes, a regex match and a pipe',
      { 'match[]': 'up{hostname=~"a|b"}' },
      '?match%5B%5D=up%7Bhostname%3D~%22a%7Cb%22%7D',
    ],
    ['a list under match[]', { 'match[]': ['up', 'node_load1'] }, '?match%5B%5D=up&match%5B%5D=node_load1'],
    ['a list under a plain key', { foo: ['a', 'b'] }, '?foo%5B%5D=a&foo%5B%5D=b'],
    ['an empty list', { query: 'up', 'match[]': [] }, '?query=up'],
    ['a list under a key that ends in {}', { 'j{}': ['x', 'y'] }, '?j%7B%7D=%5B%22x%22,%22y%22%5D'],
    ['a space', { query: 'a b' }, '?query=a+b'],
    ['a plus', { query: 'a+b' }, '?query=a%2Bb'],
    ['a colon, a dollar and a comma', { query: 'a:b$c,d' }, '?query=a:b$c,d'],
    ['a timestamp', { start: '2026-12-01T00:00:00Z', step: '15s' }, '?start=2026-12-01T00:00:00Z&step=15s'],
    ['the marks encodeURIComponent keeps', { query: '!~*()' }, '?query=!~*()'],
    ['a single quote, which fetch escapes', { query: "job='node'" }, '?query=job%3D%27node%27'],
    ['the query delimiters', { query: 'a&b=c#d?e/f@g;h' }, '?query=a%26b%3Dc%23d%3Fe%2Ff%40g%3Bh'],
    ['text that is not ASCII', { query: 'é😀' }, '?query=%C3%A9%F0%9F%98%80'],
    ['a key with spaces around it, sent as given', { ' spaced ': 'v' }, '?+spaced+=v'],
  ])('serializes %s', async (_name, params, expected) => {
    await adapterFor().proxyPrometheusQuery('/query', params);

    expect(sent().url).toBe(`http://thanos-query:10902/api/v1/query${expected}`);
  });

  it('joins a base URL that ends in slashes with a single slash', async () => {
    await adapterFor({ thanosBaseUrl: 'http://thanos-query:10902/api/v1//' }).proxyPrometheusQuery(
      '/label/hostname/values',
      {},
    );

    expect(sent().url).toBe('http://thanos-query:10902/api/v1/label/hostname/values');
  });

  it('asks /series for the hostnames as one regex matcher', async () => {
    await adapterFor().getAvailableMetricsForDevice(['a', 'b']);

    expect(sent().url).toBe('http://thanos-query:10902/api/v1/series?match%5B%5D=%7Bhostname%3D~%22a%7Cb%22%7D');
    expect(sent().headers).toEqual({ accept: 'application/json, text/plain, */*' });
  });

  it('returns the distinct metric names of the series, sorted', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        status: 'success',
        data: [{ __name__: 'up' }, { __name__: 'node_load1' }, { __name__: 'up' }, { job: 'x' }],
      }),
    );

    await expect(adapterFor().getAvailableMetricsForDevice(['a'])).resolves.toEqual(['node_load1', 'up']);
  });
});

describe('PrometheusProxyAdapter response body', () => {
  it.each([
    ['empty', () => new Response(null, { status: 200 })],
    ['not JSON', () => new Response('<html>login</html>', { status: 200 })],
    ['JSON of another shape', () => json(['up'])],
  ])('fails a query whose answer is %s and returns no metric names for it', async (_name, answer) => {
    fetchMock.mockImplementation(() => Promise.resolve(answer()));

    const query = adapterFor().proxyPrometheusQuery('/query', { query: 'up' });

    await expect(query).rejects.toBeInstanceOf(InternalServerErrorException);
    await expect(query).rejects.toMatchObject({ message: QUERY_FAILED });
    await expect(adapterFor().getAvailableMetricsForDevice(['a'])).resolves.toEqual([]);
    expect(warnLog).not.toHaveBeenCalled();
  });

  it('parses JSON whatever content type the answer carries', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(SUCCESS), { headers: { 'content-type': 'text/plain' } }),
    );

    await expect(adapterFor().proxyPrometheusQuery('/query', { query: 'up' })).resolves.toEqual(SUCCESS);
  });
});

describe('PrometheusProxyAdapter error mapping', () => {
  it.each([
    [
      'the error of a 400',
      () => json({ status: 'error', error: 'parse error' }, 400),
      BadRequestException,
      'parse error',
    ],
    ['the message of a 422', () => json({ message: 'unprocessable' }, 422), BadRequestException, 'unprocessable'],
    ['the text of a 401', () => new Response('Unauthorized', { status: 401 }), BadRequestException, 'Unauthorized'],
    ['the fallback for an empty 404', () => new Response(null, { status: 404 }), BadRequestException, QUERY_FAILED],
    ['the fallback for a 400 list', () => json(['a'], 400), BadRequestException, QUERY_FAILED],
    ['the error of a 500', () => json({ error: 'boom' }, 500), InternalServerErrorException, 'boom'],
    [
      'the text of a 502',
      () => new Response('bad gateway', { status: 502 }),
      InternalServerErrorException,
      'bad gateway',
    ],
    [
      'the fallback for an empty 503',
      () => new Response(null, { status: 503 }),
      InternalServerErrorException,
      QUERY_FAILED,
    ],
  ])('answers a failed query with %s', async (_name, answer, exception, message) => {
    fetchMock.mockImplementation(() => Promise.resolve(answer()));

    const query = adapterFor().proxyPrometheusQuery('/query', { query: 'up' });

    await expect(query).rejects.toBeInstanceOf(exception);
    await expect(query).rejects.toMatchObject({ message });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('logs the status line of a failed query and not the upstream body', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'error', error: 'parse error' }, 400));

    await expect(adapterFor().proxyPrometheusQuery('/query', { query: 'up' })).rejects.toBeInstanceOf(
      BadRequestException,
    );

    expect(errorLog.mock.calls).toEqual([['Request failed with status code 400']]);
  });

  it('maps a failed metrics lookup like a failed query', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ status: 'error', error: 'bad matcher' }, 400))
      .mockResolvedValueOnce(new Response('thanos exploded', { status: 500 }));

    const badRequest = adapterFor().getAvailableMetricsForDevice(['a']);
    await expect(badRequest).rejects.toBeInstanceOf(BadRequestException);
    await expect(badRequest).rejects.toMatchObject({ message: 'bad matcher' });
    const serverError = adapterFor().getAvailableMetricsForDevice(['a']);
    await expect(serverError).rejects.toBeInstanceOf(InternalServerErrorException);
    await expect(serverError).rejects.toMatchObject({ message: 'thanos exploded' });
    expect(warnLog).not.toHaveBeenCalled();
  });

  it.each([
    ['times out', () => timedOut(), 'timeout of 30000ms exceeded'],
    [
      'is refused',
      () => fetchFailure('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:10902'),
      'connect ECONNREFUSED 127.0.0.1:10902',
    ],
    ['is closed by the peer', () => fetchFailure('UND_ERR_SOCKET', 'other side closed'), 'socket hang up'],
  ])('fails a query and returns no metric names when the request %s', async (_name, rejection, logged) => {
    fetchMock.mockImplementation(() => Promise.reject(rejection()));

    const query = adapterFor().proxyPrometheusQuery('/query', { query: 'up' });

    await expect(query).rejects.toBeInstanceOf(InternalServerErrorException);
    await expect(query).rejects.toMatchObject({ message: QUERY_FAILED });
    expect(errorLog.mock.calls).toEqual([[logged]]);
    await expect(adapterFor().getAvailableMetricsForDevice(['a'])).resolves.toEqual([]);
    expect(warnLog.mock.calls).toEqual([[UNREACHABLE]]);
  });

  it('treats a body that breaks off as an answer, not as an upstream it cannot reach', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(brokenBody(200)));

    await expect(adapterFor().proxyPrometheusQuery('/query', { query: 'up' })).rejects.toMatchObject({
      message: QUERY_FAILED,
    });
    const metrics = adapterFor().getAvailableMetricsForDevice(['a']);
    await expect(metrics).rejects.toBeInstanceOf(InternalServerErrorException);
    await expect(metrics).rejects.toMatchObject({ message: METRICS_FAILED });
    expect(errorLog.mock.calls).toEqual([['stream has been aborted'], ['stream has been aborted']]);
    expect(warnLog).not.toHaveBeenCalled();
  });

  it('refuses a base URL that is not http or https before any request', async () => {
    const adapter = adapterFor({ thanosBaseUrl: 'thanos-query:10902/api/v1' });

    await expect(adapter.proxyPrometheusQuery('/query', { query: 'up' })).rejects.toMatchObject({
      message: QUERY_FAILED,
    });
    await expect(adapter.getAvailableMetricsForDevice(['a'])).resolves.toEqual([]);
    expect(errorLog.mock.calls).toEqual([['Unsupported protocol thanos-query:']]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('counts a query that cannot be encoded as a request that did not complete', async () => {
    await expect(adapterFor().proxyPrometheusQuery('/query', { query: 'a\ud800b' })).rejects.toMatchObject({
      message: QUERY_FAILED,
    });
    await expect(adapterFor().getAvailableMetricsForDevice(['a\ud800b'])).resolves.toEqual([]);
    expect(errorLog.mock.calls).toEqual([['URI malformed']]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails both calls on a base URL that does not parse', async () => {
    const adapter = adapterFor({ thanosBaseUrl: 'not a url' });

    await expect(adapter.proxyPrometheusQuery('/query', { query: 'up' })).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
    await expect(adapter.getAvailableMetricsForDevice(['a'])).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
