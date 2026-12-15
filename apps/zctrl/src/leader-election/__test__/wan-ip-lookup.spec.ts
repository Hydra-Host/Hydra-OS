// Proves the check urls are tried in order against loopback servers; https is routed to them in plain http.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { lookupWanIp } from '../wan-ip-lookup';

vi.mock('node:https', async () => {
  const http = await vi.importActual<typeof import('node:http')>('node:http');
  return {
    request: (url: URL, options: import('node:http').RequestOptions, onResponse: Parameters<typeof http.request>[2]) =>
      http.request(new URL(url.href.replace('https:', 'http:')), options, onResponse),
  };
});

const servers: Server[] = [];

async function serve(status: number, body: string): Promise<string> {
  const server = createServer((_req, res) => res.writeHead(status).end(body));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `https://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

describe('lookupWanIp', () => {
  it('falls through urls that are malformed, fail or answer with something other than an IPv4', async () => {
    const urls = [
      'not a url',
      await serve(500, '198.51.100.1'),
      await serve(200, '<html>blocked</html>'),
      await serve(200, '203.0.113.7\n'),
      await serve(200, '198.51.100.2'),
    ];

    expect(await lookupWanIp(urls, '127.0.0.1')).toBe('203.0.113.7');
  });

  it('never asks a plain http url, whose answer anyone on the path could forge', async () => {
    const url = await serve(200, '203.0.113.7');

    expect(await lookupWanIp([url.replace('https:', 'http:')], '127.0.0.1')).toBeNull();
  });

  it('reports nothing when no url is configured or none answers', async () => {
    expect(await lookupWanIp([], '127.0.0.1')).toBeNull();
    expect(await lookupWanIp([await serve(404, '')], '127.0.0.1')).toBeNull();
  });
});
