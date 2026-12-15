// Proves requestJson against a local server: what it sends, how it reads an answer, and how it names each failure.
// The helpers that name a transport failure are proved on errors of the shapes that fetch and node:http give.
import * as http from 'http';
import * as net from 'net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  fetchFailure,
  joinUrl,
  OutboundRequestError,
  parseJsonLeniently,
  requestJson,
  transportErrorMessage,
  transportFailure,
} from '../outbound-http';

const DEADLINE_MS = 400;
const NO_HURRY_MS = 30_000;

type Behaviour = (req: http.IncomingMessage, res: http.ServerResponse) => void;

interface ReceivedRequest {
  method: string | undefined;
  url: string | undefined;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface Failure {
  message: string;
  code?: string;
  response?: { status: number; data?: unknown };
}

function portOf(server: net.Server): number {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the server has no port');
  return address.port;
}

function answer(status: number, body: string, headers: http.OutgoingHttpHeaders = {}): Behaviour {
  return (_req, res) => {
    res.writeHead(status, headers);
    res.end(body);
  };
}

function summaryOf(error: OutboundRequestError): Failure {
  const response = error.response && { status: error.response.status, data: error.response.data };
  return { message: error.message, code: error.code, response };
}

async function failureOf(call: Promise<unknown>): Promise<Failure> {
  try {
    await call;
  } catch (error) {
    if (!(error instanceof OutboundRequestError)) throw error;
    return summaryOf(error);
  }
  throw new Error('the request did not fail');
}

function withCode(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

describe('requestJson', () => {
  let server: http.Server;
  let origin: string;
  let behaviour: Behaviour;
  let received: ReceivedRequest[];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        behaviour(req, res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${portOf(server)}`;
  });

  beforeEach(() => {
    received = [];
    behaviour = answer(200, '{"ok":true}', { 'content-type': 'application/json' });
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('sends the method, headers and body, and asks for JSON by default', async () => {
    const result = await requestJson(`${origin}/things?page=2`, {
      method: 'PUT',
      headers: { 'X-Token': 'secret', 'Content-Type': 'application/json' },
      body: '{"name":"héllo"}',
      timeoutMs: NO_HURRY_MS,
    });

    expect(result).toEqual({ status: 200, data: { ok: true } });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: 'PUT', url: '/things?page=2', body: '{"name":"héllo"}' });
    expect(received[0]?.headers).toMatchObject({
      accept: 'application/json, text/plain, */*',
      'x-token': 'secret',
      'content-type': 'application/json',
    });
  });

  it('is a GET with no body when only a deadline is given', async () => {
    await requestJson(`${origin}/things`, { timeoutMs: NO_HURRY_MS });

    expect(received[0]).toMatchObject({ method: 'GET', url: '/things', body: '' });
  });

  it('takes the target as a URL', async () => {
    await requestJson(new URL('/things?page=2', origin), { timeoutMs: NO_HURRY_MS });

    expect(received[0]).toMatchObject({ method: 'GET', url: '/things?page=2' });
  });

  it('keeps an Accept header that the caller sets, whatever its letter case', async () => {
    await requestJson(`${origin}/report`, { headers: { ACCEPT: 'text/csv' }, timeoutMs: NO_HURRY_MS });

    expect(received[0]?.headers.accept).toBe('text/csv');
  });

  it.each([
    ['a JSON object', '{"ids":["a","b"]}', { ids: ['a', 'b'] }],
    ['a JSON null', 'null', null],
    ['a JSON number', '42', 42],
    ['plain text', 'pong', 'pong'],
    ['broken JSON', '{"ids":', '{"ids":'],
    ['an empty body', '', ''],
  ])('reads %s', async (_name, body, data) => {
    behaviour = answer(200, body);

    await expect(requestJson(`${origin}/`, { timeoutMs: NO_HURRY_MS })).resolves.toEqual({ status: 200, data });
  });

  it('follows a redirect to its answer', async () => {
    behaviour = (req, res) => {
      if (req.url === '/old') {
        res.writeHead(302, { location: '/new' });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('{"moved":true}');
    };

    const result = await requestJson(`${origin}/old`, { timeoutMs: NO_HURRY_MS });

    expect(result).toEqual({ status: 200, data: { moved: true } });
    expect(received.map((request) => request.url)).toEqual(['/old', '/new']);
  });

  it.each([
    [503, '{"error":"down"}', { error: 'down' }],
    [404, 'no such thing', 'no such thing'],
    [500, '', ''],
  ])('throws on status %i and keeps the answer', async (status, body, data) => {
    behaviour = answer(status, body);

    expect(await failureOf(requestJson(`${origin}/`, { timeoutMs: NO_HURRY_MS }))).toEqual({
      message: `Request failed with status code ${status}`,
      code: undefined,
      response: { status, data },
    });
  });

  it('keeps the headers of an answer that is not a 2xx', async () => {
    behaviour = answer(429, '', { 'retry-after': '7' });

    const failure = await requestJson(`${origin}/`, { timeoutMs: NO_HURRY_MS }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(OutboundRequestError);
    expect(failure instanceof OutboundRequestError && failure.response?.headers?.get('retry-after')).toBe('7');
  });

  it('names a refused connection by its errno code', async () => {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const closedPort = portOf(probe);
    await new Promise((resolve) => probe.close(resolve));

    expect(await failureOf(requestJson(`http://127.0.0.1:${closedPort}/`, { timeoutMs: NO_HURRY_MS }))).toEqual({
      message: `connect ECONNREFUSED 127.0.0.1:${closedPort}`,
      code: 'ECONNREFUSED',
      response: undefined,
    });
  });

  it('reports a connection that closes before the answer as a hang up', async () => {
    behaviour = (req) => {
      req.socket.destroy();
    };

    expect(await failureOf(requestJson(`${origin}/`, { timeoutMs: NO_HURRY_MS }))).toEqual({
      message: 'socket hang up',
      code: 'ECONNRESET',
      response: undefined,
    });
  });

  it('gives up at the deadline when no answer starts', async () => {
    behaviour = () => undefined;

    expect(await failureOf(requestJson(`${origin}/`, { timeoutMs: DEADLINE_MS }))).toEqual({
      message: `timeout of ${DEADLINE_MS}ms exceeded`,
      code: 'ECONNABORTED',
      response: undefined,
    });
  });

  it('gives up at the deadline when the body stops arriving', async () => {
    behaviour = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"ids":');
    };

    expect(await failureOf(requestJson(`${origin}/`, { timeoutMs: DEADLINE_MS }))).toEqual({
      message: `timeout of ${DEADLINE_MS}ms exceeded`,
      code: 'ECONNABORTED',
      response: undefined,
    });
  });

  it('counts the whole exchange against the deadline, not each pause', async () => {
    behaviour = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      let parts = 0;
      const timer = setInterval(() => {
        parts += 1;
        res.write(`part${parts};`);
        if (parts === 10) {
          clearInterval(timer);
          res.end('done');
        }
      }, 60);
      res.on('close', () => clearInterval(timer));
    };

    expect(await failureOf(requestJson(`${origin}/`, { timeoutMs: DEADLINE_MS }))).toMatchObject({
      message: `timeout of ${DEADLINE_MS}ms exceeded`,
      code: 'ECONNABORTED',
    });
  });

  it('reports a body that is cut short, with the status it came with', async () => {
    behaviour = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
      res.write('{"ids":');
      setTimeout(() => res.socket?.destroy(), 30);
    };

    expect(await failureOf(requestJson(`${origin}/`, { timeoutMs: NO_HURRY_MS }))).toEqual({
      message: 'stream has been aborted',
      code: 'ERR_BAD_RESPONSE',
      response: { status: 200 },
    });
  });

  it('refuses a target that is not http or https before any request', async () => {
    expect(await failureOf(requestJson('ftp://127.0.0.1/things', { timeoutMs: NO_HURRY_MS }))).toEqual({
      message: 'Unsupported protocol ftp:',
      code: 'ERR_BAD_REQUEST',
      response: undefined,
    });
    expect(received).toEqual([]);
  });

  it('passes on the error of a request that fetch refuses to send', async () => {
    const withCredentials = origin.replace('http://', 'http://user:secret@');

    const failure = await requestJson(`${withCredentials}/`, { timeoutMs: NO_HURRY_MS }).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(TypeError);
    expect(failure).not.toBeInstanceOf(OutboundRequestError);
    expect(received).toEqual([]);
  });
});

describe('joinUrl', () => {
  it.each([
    ['https://api.test', '/things', 'https://api.test/things'],
    ['https://api.test/v2//', '//things/1', 'https://api.test/v2/things/1'],
    ['https://api.test/v2', 'things', 'https://api.test/v2/things'],
    ['https://api.test/v2/', '', 'https://api.test/v2/'],
    ['https://api.test/v2/', undefined, 'https://api.test/v2/'],
  ])('joins %j and %j with one slash', (baseUrl, path, joined) => {
    expect(joinUrl(baseUrl, path)).toBe(joined);
  });
});

describe('parseJsonLeniently', () => {
  it.each([
    ['{"a":[1,null]}', { a: [1, null] }],
    ['"quoted"', 'quoted'],
    ['false', false],
    ['not json', 'not json'],
    ['', ''],
  ])('reads %j', (text, value) => {
    expect(parseJsonLeniently(text)).toEqual(value);
  });
});

describe('transportErrorMessage', () => {
  it('joins the errors of a connect that tried several addresses', () => {
    const error = new AggregateError([
      new Error('connect ECONNREFUSED ::1:9'),
      new Error(''),
      new Error('connect ECONNREFUSED 127.0.0.1:9'),
    ]);

    expect(transportErrorMessage(error)).toBe('connect ECONNREFUSED ::1:9; connect ECONNREFUSED 127.0.0.1:9');
  });

  it('keeps the message of an aggregate that has one', () => {
    expect(transportErrorMessage(new AggregateError([new Error('inner')], 'all attempts failed'))).toBe(
      'all attempts failed',
    );
  });

  it('is the message of any other error', () => {
    expect(transportErrorMessage(new Error('socket hang up'))).toBe('socket hang up');
  });
});

describe('transportFailure', () => {
  it('keeps the errno code of the error and the answer that came before it', () => {
    const failure = transportFailure(withCode('read ECONNRESET', 'ECONNRESET'), { status: 200 });

    expect(summaryOf(failure)).toEqual({ message: 'read ECONNRESET', code: 'ECONNRESET', response: { status: 200 } });
  });

  it.each([
    ['UND_ERR_SOCKET', 'other side closed', { message: 'socket hang up', code: 'ECONNRESET' }],
    ['UND_ERR_CONNECT_TIMEOUT', 'Connect Timeout Error', { message: 'Connect Timeout Error', code: 'ETIMEDOUT' }],
  ])('puts the code %s of fetch under its errno code', (code, message, expected) => {
    expect(summaryOf(transportFailure(withCode(message, code)))).toEqual(expected);
  });

  it('has no code for an error that carries none', () => {
    expect(summaryOf(transportFailure(new Error('boom')))).toEqual({ message: 'boom' });
  });
});

describe('fetchFailure', () => {
  it('names the cause that fetch keeps under "fetch failed"', () => {
    const rejection = new TypeError('fetch failed', {
      cause: withCode('connect ECONNREFUSED 127.0.0.1:9', 'ECONNREFUSED'),
    });

    expect(summaryOf(fetchFailure(rejection))).toEqual({
      message: 'connect ECONNREFUSED 127.0.0.1:9',
      code: 'ECONNREFUSED',
    });
  });

  it('falls back to the message of the rejection when the cause has none', () => {
    const rejection = new TypeError('fetch failed', { cause: withCode('', 'EPIPE') });

    expect(summaryOf(fetchFailure(rejection))).toEqual({ message: 'fetch failed', code: 'EPIPE' });
  });

  it('takes an error with no cause as the reason itself', () => {
    expect(summaryOf(fetchFailure(withCode('read ECONNRESET', 'ECONNRESET')))).toEqual({
      message: 'read ECONNRESET',
      code: 'ECONNRESET',
    });
  });
});
