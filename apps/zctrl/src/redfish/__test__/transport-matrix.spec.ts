import http from 'node:http';
import net from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestBmc } from '../transport/bmc-response.js';
import type { RedfishRequestParams } from '../transport/requester.js';
import { defaultRedfishRequester, logger, RedfishBaseHandler, RedfishDevice } from '../vendor/base/base.js';

const ENV_KEYS = ['LOCAL_SIMULATION_ENABLED', 'SIM_REDFISH_PORT', 'SIM_BMC_CIDR', 'REDFISH_TLS_VERIFY'];
const savedEnv: Record<string, string | undefined> = {};
const servers: net.Server[] = [];
const sockets = new Set<net.Socket>();

function tracked<T extends net.Server>(server: T): T {
  server.on('connection', (socket: net.Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  servers.push(server);
  return server;
}

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('server has no port');
  return address.port;
}

async function closedPort(): Promise<number> {
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function params(url: string, timeoutS = 2): RedfishRequestParams {
  return {
    url,
    method: 'GET',
    headers: { Accept: 'application/json' },
    username: 'root',
    password: 'calvin',
    body: null,
    timeoutS,
  };
}

function jsonServer(status: number, body: unknown, headers: Record<string, string> = {}): http.Server {
  return tracked(
    http.createServer((_request, response) => {
      response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      response.end(JSON.stringify(body));
    }),
  );
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  vi.spyOn(logger, 'warning').mockImplementation(() => {});
  vi.spyOn(logger, 'error').mockImplementation(() => {});
  vi.spyOn(logger, 'debug').mockImplementation(() => {});
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.restoreAllMocks();
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe('transport matrix over defaultRedfishRequester', () => {
  it('returns ok with the status, lowercase header names and the JSON body', async () => {
    const port = await listen(jsonServer(200, { Id: 'Bios' }, { ETag: 'W/"7"' }));

    const response = await requestBmc(
      defaultRedfishRequester,
      params(`http://127.0.0.1:${port}/redfish/v1/Systems/1/Bios`),
    );

    expect(response).toMatchObject({ kind: 'ok', status: 200, body: { kind: 'json', value: { Id: 'Bios' } } });
    if (response.kind !== 'ok') throw new Error(`expected ok, got ${response.kind}`);
    expect(response.headers['etag']).toBe('W/"7"');
    expect(Object.keys(response.headers).filter((name) => name !== name.toLowerCase())).toEqual([]);
  });

  it('returns httpError notFound for a 404 error body', async () => {
    const port = await listen(
      jsonServer(404, { error: { '@Message.ExtendedInfo': [{ MessageId: 'Base.1.5.ResourceMissingAtURI' }] } }),
    );

    const response = await requestBmc(
      defaultRedfishRequester,
      params(`http://127.0.0.1:${port}/redfish/v1/Systems/Self/Bios/SD`),
    );

    expect(response).toMatchObject({
      kind: 'httpError',
      status: 404,
      messageIds: ['Base.1.5.ResourceMissingAtURI'],
      messageClass: 'notFound',
    });
  });

  it('returns httpError for an error body served with 200', async () => {
    const port = await listen(
      jsonServer(200, {
        error: {
          '@Message.ExtendedInfo': [{ MessageId: 'Base.v1_4_0.OemLicenseNotPassed' }],
          code: 'Base.v1_4_0.GeneralError',
        },
      }),
    );

    const response = await requestBmc(
      defaultRedfishRequester,
      params(`http://127.0.0.1:${port}/redfish/v1/Systems/1/Bios`),
    );

    expect(response).toMatchObject({ kind: 'httpError', status: 200, messageClass: 'licenseGated' });
  });

  it('returns a text body that is not JSON', async () => {
    const port = await listen(
      tracked(
        http.createServer((_request, response) => {
          response.writeHead(200, { 'Content-Type': 'application/xml' });
          response.end('<?xml version="1.0"?><a/>');
        }),
      ),
    );

    const response = await requestBmc(defaultRedfishRequester, params(`http://127.0.0.1:${port}/redfish/v1/$metadata`));

    expect(response).toMatchObject({ kind: 'ok', body: { kind: 'text', text: '<?xml version="1.0"?><a/>' } });
  });

  it('reuses one socket for sequential requests', async () => {
    const server = jsonServer(200, { Id: '1' });
    let connections = 0;
    server.on('connection', () => {
      connections += 1;
    });
    const port = await listen(server);

    await requestBmc(defaultRedfishRequester, params(`http://127.0.0.1:${port}/redfish/v1`));
    await requestBmc(defaultRedfishRequester, params(`http://127.0.0.1:${port}/redfish/v1`));

    expect(connections).toBe(1);
  });

  it('returns unreachable refused for a closed port', async () => {
    const port = await closedPort();

    const response = await requestBmc(defaultRedfishRequester, params(`http://127.0.0.1:${port}/redfish/v1`));

    expect(response).toMatchObject({ kind: 'unreachable', cause: 'refused' });
  });

  it('returns unreachable timeout when the BMC never answers', async () => {
    const port = await listen(tracked(net.createServer(() => {})));

    const response = await requestBmc(defaultRedfishRequester, params(`http://127.0.0.1:${port}/redfish/v1`, 0.2));

    expect(response).toMatchObject({ kind: 'unreachable', cause: 'timeout' });
  });

  it('returns unreachable reset when the BMC resets the connection', async () => {
    const port = await listen(tracked(net.createServer((socket) => socket.resetAndDestroy())));

    const response = await requestBmc(defaultRedfishRequester, params(`http://127.0.0.1:${port}/redfish/v1`));

    expect(response).toMatchObject({ kind: 'unreachable', cause: 'reset' });
  });

  it('returns unreachable tls when the TLS handshake fails', async () => {
    const port = await listen(jsonServer(200, {}));

    const response = await requestBmc(defaultRedfishRequester, params(`https://127.0.0.1:${port}/redfish/v1`));

    expect(response).toMatchObject({ kind: 'unreachable', cause: 'tls' });
  });

  it('returns unreachable hostUnreachable for an injected EHOSTUNREACH', async () => {
    const error = Object.assign(new Error('connect EHOSTUNREACH 192.0.2.10:443'), { code: 'EHOSTUNREACH' });

    const response = await requestBmc(() => Promise.reject(error), params('https://192.0.2.10:443/redfish/v1'));

    expect(response).toMatchObject({ kind: 'unreachable', cause: 'hostUnreachable' });
  });

  it('returns unreachable tls for an injected DEPTH_ZERO_SELF_SIGNED_CERT', async () => {
    const error = Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });

    const response = await requestBmc(() => Promise.reject(error), params('https://192.0.2.10:443/redfish/v1'));

    expect(response).toMatchObject({ kind: 'unreachable', cause: 'tls' });
  });
});

describe('fetch stays the legacy adapter over the transport', () => {
  function handlerFor(port: number): RedfishBaseHandler {
    process.env.LOCAL_SIMULATION_ENABLED = 'true';
    process.env.SIM_REDFISH_PORT = String(port);
    return new RedfishBaseHandler(new RedfishDevice('job-1', 'dev-1', '127.0.0.1', 'root', 'calvin'), 'job-1');
  }

  it('returns the record and fills the call-stack entry', async () => {
    const port = await listen(jsonServer(200, { Id: 'Bios' }, { ETag: 'W/"7"' }));
    const handler = handlerFor(port);

    const result = await handler.fetch('GET', '/redfish/v1/Systems/1/Bios', {});

    expect(result).toEqual({ Id: 'Bios' });
    expect(handler.device.callStack[0]).toMatchObject({ status: 200, response: { Id: 'Bios' } });
    expect(handler.device.callStack[0]?.responseHeaders['etag']).toBe('W/"7"');
  });

  it('returns {} on a refused connection and records the cause with a null status', async () => {
    const handler = handlerFor(await closedPort());

    const result = await handler.fetch('GET', '/redfish/v1', {});

    expect(result).toEqual({});
    expect(handler.device.callStack[0]).toMatchObject({ status: null, response: null, transportFailure: 'refused' });
  });

  it('returns {} on a timeout', async () => {
    const handler = handlerFor(await listen(tracked(net.createServer(() => {}))));

    const result = await handler.fetch('GET', '/redfish/v1', {}, undefined, 0.2);

    expect(result).toEqual({});
    expect(handler.device.callStack[0]?.transportFailure).toBe('timeout');
  });
});
