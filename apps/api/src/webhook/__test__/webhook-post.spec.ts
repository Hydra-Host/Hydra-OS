// Proves postWebhook against a local server: the request it sends, how it reads an answer, and how it names each failure.
// The https cases swap TLS for a plain socket inside the agent, so they need no certificate.
import { OutboundRequestError } from '@repo/utils/outbound-http';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as zlib from 'zlib';
import { postWebhook, type WebhookPostResponse } from '../webhook-post';

const TIMEOUT_MS = 400;
const MAX_BYTES = 2048;
const BODY = '{"eventType":"deployment.created","data":{"name":"héllo ☃"}}';
const HEADERS = {
  'Content-Type': 'application/json',
  'X-Webhook-Signature': 'sha256=abc123',
  'X-Webhook-Delivery': '0b8a1c9e-0000-4000-8000-000000000001',
  'User-Agent': 'Hooks/1.0',
};

type Behaviour = (req: http.IncomingMessage, res: http.ServerResponse) => void;

interface ReceivedRequest {
  method: string | undefined;
  url: string | undefined;
  rawHeaders: string[];
  headers: http.IncomingHttpHeaders;
  body: string;
}

class LoopbackAgent extends https.Agent {
  readonly connections: string[] = [];

  constructor(private readonly loopbackPort: number) {
    super({ keepAlive: false });
  }

  createConnection(options: http.ClientRequestArgs): net.Socket {
    this.connections.push(`${options.host}:${options.port}`);
    return net.connect(this.loopbackPort, '127.0.0.1');
  }
}

function portOf(server: net.Server): number {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the server has no port');
  return address.port;
}

function answer(status: number, body: string | Buffer, headers: http.OutgoingHttpHeaders = {}): Behaviour {
  return (_req, res) => {
    res.writeHead(status, headers);
    res.end(body);
  };
}

async function failureOf(call: Promise<unknown>): Promise<{ message: string; code?: string; response?: unknown }> {
  try {
    await call;
  } catch (error) {
    if (!(error instanceof OutboundRequestError)) throw error;
    return { message: error.message, code: error.code, response: error.response };
  }
  throw new Error('the request did not fail');
}

describe('postWebhook', () => {
  let server: http.Server;
  let port: number;
  let agent: LoopbackAgent;
  let behaviour: Behaviour;
  let received: ReceivedRequest[];

  const post = (endpoint: string): Promise<WebhookPostResponse> =>
    postWebhook(endpoint, {
      headers: HEADERS,
      body: BODY,
      timeoutMs: TIMEOUT_MS,
      maxResponseBytes: MAX_BYTES,
      httpsAgent: agent,
    });
  const postToServer = (path = '/hook'): Promise<WebhookPostResponse> => post(`http://127.0.0.1:${port}${path}`);

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({
          method: req.method,
          url: req.url,
          rawHeaders: req.rawHeaders,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        behaviour(req, res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = portOf(server);
  });

  beforeEach(() => {
    received = [];
    agent = new LoopbackAgent(port);
    behaviour = answer(200, '{"received":true}', { 'content-type': 'application/json' });
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  describe('the request', () => {
    it('posts the body under the delivery headers, then its length and the encodings it reads', async () => {
      await postToServer('/hooks/in?x=1&y=two#fragment');

      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ method: 'POST', url: '/hooks/in?x=1&y=two', body: BODY });
      expect(received[0].rawHeaders.slice(0, received[0].rawHeaders.indexOf('Host'))).toEqual([
        'Accept',
        'application/json, text/plain, */*',
        'Content-Type',
        'application/json',
        'X-Webhook-Signature',
        'sha256=abc123',
        'X-Webhook-Delivery',
        '0b8a1c9e-0000-4000-8000-000000000001',
        'User-Agent',
        'Hooks/1.0',
        'Content-Length',
        String(Buffer.byteLength(BODY)),
        'Accept-Encoding',
        'gzip, compress, deflate, br',
      ]);
      expect(received[0].headers.host).toBe(`127.0.0.1:${port}`);
    });

    it('keeps an escaped path and query as written', async () => {
      await postToServer('/a%20b/c?q=%7B1%7D&e=');

      expect(received[0].url).toBe('/a%20b/c?q=%7B1%7D&e=');
    });

    it('posts to the root path when the endpoint names none', async () => {
      await post(`http://127.0.0.1:${port}`);

      expect(received[0].url).toBe('/');
    });

    it.each([
      ['user:p%40ss', 'user:p@ss'],
      ['user', 'user:'],
      [':secret', ':secret'],
      ['us%ZZer:pw', 'us%ZZer:pw'],
    ])('sends the credentials %s of the endpoint as Basic authentication', async (credentials, decoded) => {
      await post(`http://${credentials}@127.0.0.1:${port}/hook`);

      expect(received[0].headers.authorization).toBe(`Basic ${Buffer.from(decoded).toString('base64')}`);
    });

    it('sends no Authorization header for an endpoint without credentials', async () => {
      await postToServer();

      expect(received[0].headers.authorization).toBeUndefined();
    });

    it('reaches an https endpoint only through the given agent', async () => {
      const result = await post('https://hooks.example.test/in?z=1');

      expect(result).toEqual({ status: 200, statusText: 'OK', data: { received: true } });
      expect(agent.connections).toEqual(['hooks.example.test:443']);
      expect(received[0]).toMatchObject({ method: 'POST', url: '/in?z=1', body: BODY });
      expect(received[0].headers.host).toBe('hooks.example.test');
    });

    it('hands the agent the port and the bare address of an https endpoint', async () => {
      await post('https://[2001:db8::1]:8443/in');

      expect(agent.connections).toEqual(['2001:db8::1:8443']);
      expect(received[0].headers.host).toBe('[2001:db8::1]:8443');
    });

    it('does not use the agent for an http endpoint', async () => {
      await postToServer();

      expect(agent.connections).toEqual([]);
    });

    it('refuses an endpoint that is neither http nor https', async () => {
      expect(await failureOf(post(`ftp://127.0.0.1:${port}/hook`))).toEqual({
        message: 'Unsupported protocol ftp:',
        code: 'ERR_BAD_REQUEST',
        response: undefined,
      });
      expect(received).toEqual([]);
    });
  });

  describe('the answer', () => {
    it.each([
      ['a JSON object', 200, 'OK', '{"received":true}', { received: true }],
      ['JSON behind a byte order mark', 201, 'Created', '﻿{"received":true}', { received: true }],
      ['a JSON null', 200, 'OK', 'null', null],
      ['a JSON number', 200, 'OK', '123', 123],
      ['plain text', 200, 'OK', 'OK', 'OK'],
      ['broken JSON', 200, 'OK', '{"a":', '{"a":'],
      ['an empty body', 204, 'No Content', '', ''],
      [
        'an error with a JSON body',
        500,
        'Internal Server Error',
        '{"error":{"message":"boom"}}',
        { error: { message: 'boom' } },
      ],
      ['an error with a text body', 404, 'Not Found', 'no such hook', 'no such hook'],
      ['an error with a falsy JSON body', 500, 'Internal Server Error', '0', 0],
    ])('resolves with %s', async (_name, status, statusText, body, data) => {
      behaviour = answer(status, body);

      await expect(postToServer()).resolves.toEqual({ status, statusText, data });
    });

    it('carries the reason phrase that the endpoint sends', async () => {
      behaviour = (_req, res) => {
        res.writeHead(200, 'Fine By Me');
        res.end('{}');
      };

      await expect(postToServer()).resolves.toEqual({ status: 200, statusText: 'Fine By Me', data: {} });
    });

    it('does not follow a redirect', async () => {
      behaviour = answer(302, 'see other', { location: `http://127.0.0.1:${port}/elsewhere` });

      await expect(postToServer()).resolves.toEqual({ status: 302, statusText: 'Found', data: 'see other' });
      expect(received.map((request) => request.url)).toEqual(['/hook']);
    });

    it.each([
      ['gzip', zlib.gzipSync('{"encoded":true}')],
      ['x-gzip', zlib.gzipSync('{"encoded":true}')],
      ['GZIP', zlib.gzipSync('{"encoded":true}')],
      ['compress', zlib.gzipSync('{"encoded":true}')],
      ['deflate', zlib.deflateSync('{"encoded":true}')],
      ['deflate', zlib.deflateRawSync('{"encoded":true}')],
      ['br', zlib.brotliCompressSync('{"encoded":true}')],
      ['zstd', zlib.zstdCompressSync('{"encoded":true}')],
    ])('decodes a %s body', async (encoding, body) => {
      behaviour = answer(200, body, { 'content-encoding': encoding });

      await expect(postToServer()).resolves.toEqual({ status: 200, statusText: 'OK', data: { encoded: true } });
    });

    it('decodes a gzip body that ends without its trailer', async () => {
      behaviour = answer(200, zlib.gzipSync('{"encoded":"no trailer"}').subarray(0, -8), {
        'content-encoding': 'gzip',
      });

      await expect(postToServer()).resolves.toMatchObject({ status: 200, data: { encoded: 'no trailer' } });
    });

    it.each(['identity', 'snappy'])('reads a body marked %s as it is', async (encoding) => {
      behaviour = answer(200, '{"plain":true}', { 'content-encoding': encoding });

      await expect(postToServer()).resolves.toMatchObject({ status: 200, data: { plain: true } });
    });

    it('does not decode the body of a 204', async () => {
      behaviour = answer(204, '', { 'content-encoding': 'gzip' });

      await expect(postToServer()).resolves.toEqual({ status: 204, statusText: 'No Content', data: '' });
    });

    it('rejects a body that is not in its stated encoding, with the status it came with', async () => {
      behaviour = answer(200, 'this is not gzip', { 'content-encoding': 'gzip' });

      expect(await failureOf(postToServer())).toEqual({
        message: 'incorrect header check',
        code: 'Z_DATA_ERROR',
        response: { status: 200 },
      });
    });
  });

  describe('the size limit', () => {
    it('accepts a body of exactly the limit', async () => {
      behaviour = answer(200, 'x'.repeat(MAX_BYTES));

      await expect(postToServer()).resolves.toMatchObject({ status: 200, data: 'x'.repeat(MAX_BYTES) });
    });

    it.each([200, 500])('rejects a longer body of a %i without a response', async (status) => {
      behaviour = answer(status, 'x'.repeat(MAX_BYTES + 1));

      expect(await failureOf(postToServer())).toEqual({
        message: `maxContentLength size of ${MAX_BYTES} exceeded`,
        code: 'ERR_BAD_RESPONSE',
        response: undefined,
      });
    });

    it('counts a compressed body by its decoded size', async () => {
      const compressed = zlib.gzipSync('x'.repeat(MAX_BYTES + 500));
      behaviour = answer(200, compressed, { 'content-encoding': 'gzip' });

      expect(compressed.length).toBeLessThan(MAX_BYTES);
      expect(await failureOf(postToServer())).toMatchObject({
        message: `maxContentLength size of ${MAX_BYTES} exceeded`,
        code: 'ERR_BAD_RESPONSE',
      });
    });
  });

  describe('the time limit', () => {
    const timedOut = {
      message: `timeout of ${TIMEOUT_MS}ms exceeded`,
      code: 'ECONNABORTED',
      response: undefined,
    };

    it('gives up when no answer starts in time', async () => {
      behaviour = () => undefined;

      expect(await failureOf(postToServer())).toEqual(timedOut);
    });

    it.each([200, 502])('gives up when the body of a %i stops arriving', async (status) => {
      behaviour = (_req, res) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.write('{"a":');
      };

      expect(await failureOf(postToServer())).toEqual(timedOut);
    });

    it('allows a body that keeps arriving for longer than the limit', async () => {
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

      await expect(postToServer()).resolves.toMatchObject({
        status: 200,
        data: 'part1;part2;part3;part4;part5;part6;part7;part8;part9;part10;done',
      });
    });
  });

  describe('a broken connection', () => {
    it('names a refused connection by its errno code', async () => {
      const probe = net.createServer();
      await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
      const closedPort = portOf(probe);
      await new Promise((resolve) => probe.close(resolve));

      expect(await failureOf(post(`http://127.0.0.1:${closedPort}/hook`))).toEqual({
        message: `connect ECONNREFUSED 127.0.0.1:${closedPort}`,
        code: 'ECONNREFUSED',
        response: undefined,
      });
    });

    it('reports an endpoint that closes before it answers', async () => {
      behaviour = (req) => {
        req.socket.destroy();
      };

      expect(await failureOf(postToServer())).toEqual({
        message: 'socket hang up',
        code: 'ECONNRESET',
        response: undefined,
      });
    });

    it.each([
      ['a body of a stated length', { 'content-length': '100' }],
      ['a chunked body', {}],
    ])('reports %s that is cut short, with the status it came with', async (_name, headers) => {
      behaviour = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', ...headers });
        res.write('{"a":');
        setTimeout(() => res.socket?.destroy(), 30);
      };

      expect(await failureOf(postToServer())).toEqual({
        message: 'stream has been aborted',
        code: 'ERR_BAD_RESPONSE',
        response: { status: 200 },
      });
    });

    it('reports an answer that is not HTTP by the code of the parser', async () => {
      behaviour = (req) => {
        req.socket.end('this is not http\r\n\r\n');
      };

      expect(await failureOf(postToServer())).toMatchObject({ code: 'HPE_INVALID_CONSTANT', response: undefined });
    });
  });
});
