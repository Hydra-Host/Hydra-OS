import { createServer, type IncomingMessage } from 'node:http';

import { getErrorMessage } from '@repo/utils';

import type { FakeRedfishBmc } from './fake-redfish-bmc.js';

export interface FakeHttpServer {
  readonly origin: string;
  close(): Promise<void>;
}

function readBody(request: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(chunks.length === 0 ? null : Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function firstHeader(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

export function startFakeHttpServer(fake: FakeRedfishBmc): Promise<FakeHttpServer> {
  const server = createServer((request, response) => {
    void readBody(request)
      .then((body) => {
        const reply = fake.handle({
          method: (request.method ?? 'GET').toUpperCase(),
          path: request.url ?? '/',
          ifMatch: firstHeader(request.headers['if-match']),
          contentType: firstHeader(request.headers['content-type']),
          body,
        });
        response.writeHead(reply.status, { ...reply.headers });
        response.end(reply.text);
      })
      .catch((error: unknown) => {
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { code: 'Base.1.8.InternalError', message: getErrorMessage(error) } }));
      });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address !== null && typeof address === 'object' ? address.port : 0;
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}
