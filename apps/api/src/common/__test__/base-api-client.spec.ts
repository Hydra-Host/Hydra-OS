import { HttpException, HttpStatus } from '@nestjs/common';
import { sleep } from '@repo/utils';
import { LoggerService } from 'src/logger/logger.service';
import { afterEach, describe, expect, it, Mock, vi } from 'vitest';
import { z } from 'zod';
import { BaseApiClient } from '../base-api-client';
import { SandboxOutboundBlockedException } from '../errors/sandbox-outbound-blocked.exception';

vi.mock('@repo/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@repo/utils')>()),
  sleep: vi.fn(() => Promise.resolve()),
}));

const BodySchema = z.object({ ok: z.boolean() });

class TestApiClient extends BaseApiClient {
  constructor(logger: LoggerService) {
    super(logger);
    this.baseUrl = 'https://upstream.test';
    this.headers = { 'Content-Type': 'application/json' };
  }

  call(method: string, retryNonIdempotent?: boolean) {
    return this.request({ method, url: '/thing', schema: BodySchema, retryNonIdempotent });
  }

  send(config: { method?: string; url?: string; params?: Record<string, unknown>; data?: unknown }) {
    return this.request({ ...config, schema: BodySchema });
  }

  sendWith(headers: Record<string, string>) {
    return this.request({ method: 'POST', url: '/thing', data: { a: 1 }, headers, schema: BodySchema });
  }

  withDefaults(baseUrl: string, headers: Record<string, string>, params?: Record<string, unknown>) {
    this.baseUrl = baseUrl;
    this.headers = headers;
    this.params = params;
    return this;
  }

  static backoff(attempt: number): number {
    return TestApiClient.backoffDelayMs(attempt);
  }
}

function makeLogger(): LoggerService {
  return {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    verbose: vi.fn(),
    setContext: vi.fn().mockReturnThis(),
  } as unknown as LoggerService;
}

function statusResponse(status: number, data: unknown = {}): Response {
  return new Response(JSON.stringify(data), { status });
}

function connectionError(code: string): TypeError {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
}

function okResponse(): Response {
  return Response.json({ ok: true });
}

type FetchMock = Mock<(url: string, init: RequestInit) => Promise<Response>>;

function makeClient(): { client: TestApiClient; request: FetchMock; logger: LoggerService } {
  const request = vi.fn(async (_url: string, _init: RequestInit) => okResponse());
  vi.stubGlobal('fetch', request);
  const logger = makeLogger();
  return { client: new TestApiClient(logger), request, logger };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(sleep).mockClear();
});

describe('BaseApiClient retry policy', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not retry a POST that always 503s', async () => {
    const { client, request } = makeClient();
    request.mockImplementation(async () => statusResponse(503));

    await expect(client.call('POST')).rejects.toBeInstanceOf(HttpException);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('retries a POST when retryNonIdempotent is opted in', async () => {
    const { client, request } = makeClient();
    request.mockImplementationOnce(async () => statusResponse(503));

    await expect(client.call('POST', true)).resolves.toEqual({ ok: true });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('does not retry a PATCH that always 503s', async () => {
    const { client, request } = makeClient();
    request.mockImplementation(async () => statusResponse(503));

    await expect(client.call('PATCH')).rejects.toBeInstanceOf(HttpException);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'])(
    'retries a GET on the transport error %s',
    async (code) => {
      const { client, request } = makeClient();
      request.mockImplementationOnce(async () => {
        throw connectionError(code);
      });

      await expect(client.call('GET')).resolves.toEqual({ ok: true });
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it('retries a GET when the deadline passes', async () => {
    const { client, request } = makeClient();
    request.mockImplementationOnce(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });

    await expect(client.call('GET')).resolves.toEqual({ ok: true });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('retries a GET when the deadline passes while the body arrives', async () => {
    const { client, request } = makeClient();
    request.mockImplementationOnce(async () => {
      const response = okResponse();
      vi.spyOn(response, 'text').mockRejectedValue(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      );
      return response;
    });

    await expect(client.call('GET')).resolves.toEqual({ ok: true });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([429, 502, 503, 504])('retries a GET on a transient %i', async (status) => {
    const { client, request } = makeClient();
    request.mockImplementationOnce(async () => statusResponse(status));

    await expect(client.call('GET')).resolves.toEqual({ ok: true });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('does not retry a GET on a non-transient 400', async () => {
    const { client, request } = makeClient();
    request.mockImplementation(async () => statusResponse(400));

    await expect(client.call('GET')).rejects.toBeInstanceOf(HttpException);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not retry a GET that the upstream refuses to connect', async () => {
    const { client, request } = makeClient();
    request.mockImplementation(async () => {
      throw connectionError('ECONNREFUSED');
    });

    await expect(client.call('GET')).rejects.toBeInstanceOf(HttpException);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not retry a GET whose answer breaks off in the body', async () => {
    const { client, request } = makeClient();
    request.mockImplementation(async () => {
      const response = okResponse();
      vi.spyOn(response, 'text').mockRejectedValue(new TypeError('terminated'));
      return response;
    });

    await expect(client.call('GET')).rejects.toBeInstanceOf(HttpException);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('clamps exponential backoff at the MAX_BACKOFF_MS ceiling', () => {
    expect(TestApiClient.backoff(1)).toBe(1000);
    expect(TestApiClient.backoff(4)).toBe(8000);
    expect(TestApiClient.backoff(6)).toBe(30000);
    expect(TestApiClient.backoff(10)).toBe(30000);
  });

  it('caps at MAX_RETRIES attempts with exponential backoff delays', async () => {
    const { client, request } = makeClient();
    request.mockImplementation(async () => statusResponse(503));

    await expect(client.call('GET')).rejects.toBeInstanceOf(HttpException);

    expect(request).toHaveBeenCalledTimes(5);
    expect(vi.mocked(sleep).mock.calls.map(([ms]) => ms)).toEqual([1000, 2000, 4000, 8000]);
  });
});

describe('BaseApiClient request', () => {
  it('joins the base URL and the path whatever slashes they carry', async () => {
    const { client, request } = makeClient();

    await client.withDefaults('https://upstream.test/api/', {}).send({ url: '/thing' });
    await client.withDefaults('https://upstream.test/api', {}).send({ url: 'thing' });
    await client.withDefaults('https://upstream.test/api', {}).send({});
    await client.withDefaults('https://upstream.test/api', {}).send({ url: 'https://other.test/x?y=1#top' });

    expect(request.mock.calls.map(([url]) => url)).toEqual([
      'https://upstream.test/api/thing',
      'https://upstream.test/api/thing',
      'https://upstream.test/api',
      'https://other.test/x?y=1',
    ]);
  });

  it('repeats the key of an array parameter and puts a nested key in brackets', async () => {
    const { client, request } = makeClient();
    client.withDefaults('https://upstream.test', {}, { tenant: 'a b', page: 1 });

    await client.send({
      url: '/thing?fixed=1',
      params: {
        page: 2,
        ids: ['x', 'y'],
        filter: { state: 'on', tags: ['t1', 't2'] },
        since: new Date('2026-01-02T03:04:05.000Z'),
        none: null,
        skipped: undefined,
        flag: false,
        text: "it's (a) *test*!",
      },
    });

    expect(request.mock.calls[0][0]).toBe(
      'https://upstream.test/thing?fixed=1&tenant=a%20b&page=2&ids=x&ids=y' +
        '&filter%5Bstate%5D=on&filter%5Btags%5D=t1&filter%5Btags%5D=t2' +
        '&since=2026-01-02T03%3A04%3A05.000Z&none=&flag=false&text=it%27s%20%28a%29%20%2Atest%2A%21',
    );
  });

  it('sends an object as JSON, a string as it is, and no body without data', async () => {
    const { client, request } = makeClient();
    client.withDefaults('https://upstream.test', { Authorization: 'Bearer token' });

    await client.send({ method: 'POST', url: '/thing', data: { a: 1 } });
    await client.send({ method: 'POST', url: '/thing', data: 'raw text' });
    await client.send({ method: 'GET', url: '/thing' });

    const sent = request.mock.calls.map(([, init]) => ({
      method: init.method,
      body: init.body,
      contentType: new Headers(init.headers).get('content-type'),
      accept: new Headers(init.headers).get('accept'),
      authorization: new Headers(init.headers).get('authorization'),
    }));
    expect(sent).toEqual([
      {
        method: 'POST',
        body: '{"a":1}',
        contentType: 'application/json',
        accept: 'application/json, text/plain, */*',
        authorization: 'Bearer token',
      },
      {
        method: 'POST',
        body: 'raw text',
        contentType: 'application/x-www-form-urlencoded',
        accept: 'application/json, text/plain, */*',
        authorization: 'Bearer token',
      },
      {
        method: 'GET',
        body: undefined,
        contentType: null,
        accept: 'application/json, text/plain, */*',
        authorization: 'Bearer token',
      },
    ]);
  });

  it('lets a header of the call replace a default header whatever its letter case', async () => {
    const { client, request } = makeClient();
    client.withDefaults('https://upstream.test', { 'Content-Type': 'application/json', Accept: 'text/csv' });

    await client.sendWith({ 'content-type': 'application/vnd.test+json' });

    const sent = new Headers(request.mock.calls[0][1].headers);
    expect(sent.get('content-type')).toBe('application/vnd.test+json');
    expect(sent.get('accept')).toBe('text/csv');
  });

  it('marks a write that names no type as a form', async () => {
    const { client, request } = makeClient();
    client.withDefaults('https://upstream.test', {});

    await client.send({ method: 'post', url: '/thing' });
    await client.send({ method: 'DELETE', url: '/thing' });

    expect(request.mock.calls.map(([, init]) => new Headers(init.headers).get('content-type'))).toEqual([
      'application/x-www-form-urlencoded',
      null,
    ]);
  });

  it('gives each attempt a 15 second deadline', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const { client } = makeClient();

    await client.call('GET');

    expect(timeout).toHaveBeenCalledWith(15_000);
    timeout.mockRestore();
  });

  it('parses the answer with the schema of the call', async () => {
    const { client, request } = makeClient();
    request.mockImplementation(async () => Response.json({ ok: 'yes' }));

    await expect(client.call('GET')).rejects.toMatchObject({
      message: 'Unable to fetch data from external service',
      status: HttpStatus.INTERNAL_SERVER_ERROR,
    });
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('BaseApiClient upstream errors', () => {
  it('includes the client name and upstream status for a non-404 response', async () => {
    const { client, request } = makeClient();
    request.mockImplementation(async () => statusResponse(HttpStatus.BAD_REQUEST));

    await expect(client.call('GET')).rejects.toMatchObject({
      message: 'TestApiClient request failed with status 400',
      status: HttpStatus.BAD_REQUEST,
    });
  });

  it('does not include the upstream body for a non-404 response', async () => {
    const { client, request } = makeClient();
    request.mockImplementation(async () => statusResponse(HttpStatus.BAD_REQUEST, { secret: 'upstream body' }));

    const error = await client.call('GET').catch((error: unknown) => error);

    expect(error).toBeInstanceOf(HttpException);
    expect(JSON.stringify(error)).not.toContain('upstream body');
  });

  it('logs the status and the upstream error message, never the body', async () => {
    const { client, request, logger } = makeClient();
    request.mockImplementation(async () =>
      statusResponse(HttpStatus.BAD_REQUEST, { secret: 'upstream body', error: { message: 'bad filter' } }),
    );

    await client.call('GET').catch(() => undefined);

    expect(logger.error).toHaveBeenCalledWith('TestApiClient request failed: status=400 message=bad filter');
  });

  it('logs the code and the reason when no response arrives', async () => {
    const { client, request, logger } = makeClient();
    request.mockImplementation(async () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), { code: 'ECONNREFUSED' }),
      });
    });

    await client.call('GET').catch(() => undefined);

    expect(logger.error).toHaveBeenCalledWith(
      'TestApiClient request failed: No response received (ECONNREFUSED) → connect ECONNREFUSED 10.0.0.1:443',
    );
  });

  it('carries no cause for a non-404 response', async () => {
    const { client, request } = makeClient();
    request.mockImplementation(async () => statusResponse(HttpStatus.BAD_REQUEST));

    await expect(client.call('GET')).rejects.not.toHaveProperty('cause');
  });

  it('keeps the generic message for a 404 response', async () => {
    const { client, request } = makeClient();
    request.mockImplementation(async () => statusResponse(HttpStatus.NOT_FOUND, { secret: 'upstream body' }));

    await expect(client.call('GET')).rejects.toMatchObject({
      message: 'Requested resource not found in external service',
      status: HttpStatus.NOT_FOUND,
    });
  });

  it('keeps the generic message when no upstream response exists', async () => {
    const { client, request } = makeClient();
    request.mockImplementation(async () => {
      throw connectionError('ECONNREFUSED');
    });

    await expect(client.call('GET')).rejects.toMatchObject({
      message: 'Unable to fetch data from external service',
      status: HttpStatus.INTERNAL_SERVER_ERROR,
    });
  });
});

describe('BaseApiClient sandbox mode', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('refuses the call before any request leaves the process', async () => {
    vi.stubEnv('BROKKR_SANDBOX', 'true');
    const { client, request } = makeClient();

    await expect(client.call('GET')).rejects.toBeInstanceOf(SandboxOutboundBlockedException);
    expect(request).not.toHaveBeenCalled();
  });
});
