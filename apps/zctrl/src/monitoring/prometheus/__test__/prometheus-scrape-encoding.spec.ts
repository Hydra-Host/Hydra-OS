// Proves the scrape and remote-write transport never decodes a reply beyond identity, gzip and deflate.
// Setup: loopback http server on an ephemeral port.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { deflateSync, gzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createHttpPrometheusFetcher, MAX_BODY_BYTES } from '../prometheus-fetch.adapter';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

describe('createHttpPrometheusFetcher content encodings', () => {
  let server: Server;
  let handler: Handler;
  let base: string;
  const fetcher = createHttpPrometheusFetcher();

  beforeEach(async () => {
    handler = (_req, res) => res.end('');
    server = createServer((req, res) => handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('server has no port');
    base = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('returns an identity body and asks for identity', async () => {
    let acceptEncoding: string | undefined;
    handler = (req, res) => {
      acceptEncoding = req.headers['accept-encoding'];
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('up 1\n');
    };
    const response = await fetcher.get(`${base}/metrics`, 5);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('up 1\n');
    expect(acceptEncoding).toBe('identity');
  });

  it('decodes a gzip body', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end(gzipSync('up 2\n'));
    };
    const response = await fetcher.get(`${base}/metrics`, 5);
    expect(await response.text()).toBe('up 2\n');
  });

  it('decodes a deflate body', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-encoding': 'deflate' });
      res.end(deflateSync('up 4\n'));
    };
    const response = await fetcher.get(`${base}/metrics`, 5);
    expect(await response.text()).toBe('up 4\n');
  });

  it('decodes stacked codings in reverse order', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-encoding': 'deflate, gzip' });
      res.end(gzipSync(deflateSync('up 5\n')));
    };
    const response = await fetcher.get(`${base}/metrics`, 5);
    expect(await response.text()).toBe('up 5\n');
  });

  it('rejects a raw body larger than the limit', { timeout: 20_000 }, async () => {
    handler = (_req, res) => {
      res.on('error', () => undefined);
      res.writeHead(200);
      const chunk = Buffer.alloc(1024 * 1024);
      let sent = 0;
      const pump = () => {
        while (sent <= MAX_BODY_BYTES) {
          sent += chunk.length;
          if (!res.write(chunk)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      pump();
    };
    await expect(fetcher.get(`${base}/metrics`, 15)).rejects.toThrow(/exceeds/);
  });

  it('rejects a gzip body that expands beyond the limit', { timeout: 20_000 }, async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end(gzipSync(Buffer.alloc(MAX_BODY_BYTES + 1)));
    };
    const response = await fetcher.get(`${base}/metrics`, 15);
    await expect(response.text()).rejects.toMatchObject({ code: 'ERR_BUFFER_TOO_LARGE' });
  });

  it('rejects a br reply by naming the encoding without decoding it', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-encoding': 'br' });
      res.end(Buffer.from('not brotli data'));
    };
    const outcome = await fetcher.get(`${base}/metrics`, 5).then(
      (response) => response.text(),
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome).toHaveProperty('message', 'Unsupported content-encoding: br');
  });

  it.each(['zstd', 'gzip, br', 'compress', 'unknown-coding'])('rejects the content-encoding %s', async (coding) => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-encoding': coding });
      res.end(gzipSync('up 3\n'));
    };
    await expect(fetcher.get(`${base}/metrics`, 5)).rejects.toThrow(/Unsupported content-encoding: (zstd|br|compress|unknown-coding)/);
  });

  it('rejects a non-200 reply with br', async () => {
    handler = (_req, res) => {
      res.writeHead(503, { 'content-encoding': 'br' });
      res.end('down');
    };
    await expect(fetcher.get(`${base}/metrics`, 5)).rejects.toThrow('Unsupported content-encoding: br');
  });

  it('rejects a remote-write response with br', async () => {
    handler = (_req, res) => {
      res.writeHead(400, { 'content-encoding': 'br' });
      res.end('bad');
    };
    await expect(fetcher.post(`${base}/write`, new Uint8Array([1, 2, 3]), {}, 5)).rejects.toThrow(
      'Unsupported content-encoding: br',
    );
  });

  it('accepts a bodyless remote-write response that names an unsupported coding', async () => {
    handler = (_req, res) => {
      res.writeHead(204, { 'content-encoding': 'br' });
      res.end();
    };
    const response = await fetcher.post(`${base}/write`, new Uint8Array([1]), {}, 5);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
  });

  it('returns an empty text for a gzip reply with an empty body', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': '0' });
      res.end();
    };
    const response = await fetcher.get(`${base}/metrics`, 5);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
  });

  it('refuses a url that carries credentials', async () => {
    const url = base.replace('http://', 'http://user:secret@');
    await expect(fetcher.get(`${url}/metrics`, 5)).rejects.toThrow('Request URL must not include credentials');
    await expect(fetcher.post(`${url}/write`, new Uint8Array([1]), {}, 5)).rejects.toThrow(
      'Request URL must not include credentials',
    );
  });

  it('sends the remote-write body with identity encoding requested', async () => {
    const received: { body: Buffer; acceptEncoding: string | undefined; contentType: string | undefined }[] = [];
    handler = (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({
          body: Buffer.concat(chunks),
          acceptEncoding: req.headers['accept-encoding'],
          contentType: req.headers['content-type'],
        });
        res.writeHead(204);
        res.end();
      });
    };
    const response = await fetcher.post(
      `${base}/write`,
      new Uint8Array([1, 2, 3]),
      { 'Content-Type': 'application/x-protobuf', 'Accept-Encoding': 'br' },
      5,
    );
    expect(response.status).toBe(204);
    expect(received).toEqual([
      { body: Buffer.from([1, 2, 3]), acceptEncoding: 'identity', contentType: 'application/x-protobuf' },
    ]);
  });

  it('returns a redirect as its own status without following it', async () => {
    let hits = 0;
    handler = (_req, res) => {
      hits += 1;
      res.writeHead(302, { location: '/elsewhere' });
      res.end();
    };
    const response = await fetcher.get(`${base}/metrics`, 5);
    expect(response.status).toBe(302);
    expect(hits).toBe(1);
  });

  it('reports a timeout when the target does not answer in time', async () => {
    handler = () => undefined;
    await expect(fetcher.get(`${base}/metrics`, 0.2)).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('reports a timeout when the body stalls after the headers', async () => {
    handler = (_req, res) => {
      res.writeHead(200);
      res.write('up 1\n');
    };
    await expect(fetcher.get(`${base}/metrics`, 0.2)).rejects.toMatchObject({
      name: 'TimeoutError',
      message: expect.stringContaining('timeout'),
    });
  });

  it('reports a timeout for a remote-write push that is not answered', async () => {
    handler = () => undefined;
    await expect(fetcher.post(`${base}/write`, new Uint8Array([1]), {}, 0.2)).rejects.toMatchObject({
      name: 'TimeoutError',
    });
  });
});
