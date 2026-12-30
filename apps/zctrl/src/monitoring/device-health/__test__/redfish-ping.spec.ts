// Pins which Redfish service-root statuses count as reachable, and that the probe stays on the BMC's origin.
// The simulated-BMC env routes 127.0.0.1 to a local port that answers plain http and self-signed https.
import { createServer, type Server } from 'node:http';
import { createServer as createSecureServer, type Server as SecureServer } from 'node:https';
import { createServer as createListener, type AddressInfo, type Server as Listener } from 'node:net';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { logWarning } from '../../../logger/logger.service';
import { probeRedfishServiceRoot } from '../redfish-ping';
import { selfSignedCertificate } from './self-signed-certificate.testutil';

vi.mock('../../../logger/logger.service', () => ({ logWarning: vi.fn(async () => undefined) }));

const ENV_KEYS = ['LOCAL_SIMULATION_ENABLED', 'SIM_REDFISH_PORT', 'SIM_BMC_CIDR', 'REDFISH_TLS_VERIFY'];

describe('probeRedfishServiceRoot', () => {
  let server: Server;
  let secure: SecureServer;
  let listener: Listener;
  const securePaths: string[] = [];
  let status = 200;
  let redirectTo: string | null = null;
  let redirectsLeft = 0;
  let hangAfterFirst = false;
  const paths: string[] = [];
  let other: Server;
  let otherPort = 0;
  const otherPaths: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    server = createServer((req, res) => {
      paths.push(req.url ?? '');
      if (hangAfterFirst && paths.length > 1) return;
      if (redirectsLeft > 0) {
        redirectsLeft -= 1;
        res.writeHead(302, { location: `/redfish/v1/hop-${paths.length}` });
      } else if (redirectTo !== null && paths.length === 1) {
        res.writeHead(302, { location: redirectTo });
      } else {
        res.writeHead(status);
      }
      res.end('{}');
    });
    secure = createSecureServer(selfSignedCertificate('127.0.0.1'), (req, res) => {
      securePaths.push(req.url ?? '');
      res.writeHead(200);
      res.end('{}');
    });
    listener = createListener((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', (first) => {
        const tls = first[0] === 0x16;
        socket.pause();
        socket.unshift(first);
        (tls ? secure : server).emit('connection', socket);
        if (!tls) socket.resume();
      });
    });
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    other = createServer((req, res) => {
      otherPaths.push(req.url ?? '');
      res.writeHead(200);
      res.end('{}');
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const otherAddress: AddressInfo | string | null = other.address();
    if (otherAddress === null || typeof otherAddress === 'string') throw new Error('server is not listening on a port');
    otherPort = otherAddress.port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    secure.closeAllConnections();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    other.closeAllConnections();
    await new Promise<void>((resolve) => other.close(() => resolve()));
  });

  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    const address: AddressInfo | string | null = listener.address();
    if (address === null || typeof address === 'string') throw new Error('server is not listening on a port');
    process.env.LOCAL_SIMULATION_ENABLED = 'true';
    process.env.SIM_REDFISH_PORT = String(address.port);
    process.env.SIM_BMC_CIDR = '127.0.0.0/8';
    delete process.env.REDFISH_TLS_VERIFY;
    status = 200;
    redirectTo = null;
    redirectsLeft = 0;
    hangAfterFirst = false;
    paths.length = 0;
    securePaths.length = 0;
    otherPaths.length = 0;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it.each([
    [200, true],
    [401, true],
    [403, false],
    [404, false],
    [500, false],
    [204, false],
  ])('treats HTTP %i as reachable=%s', async (code, expected) => {
    status = code;
    await expect(probeRedfishServiceRoot('127.0.0.1')).resolves.toBe(expected);
    expect(paths).toEqual(['/redfish/v1/']);
  });

  it('follows a redirect and judges the final status', async () => {
    redirectTo = '/redfish/v1/login';
    status = 401;
    await expect(probeRedfishServiceRoot('127.0.0.1')).resolves.toBe(true);
    expect(paths).toEqual(['/redfish/v1/', '/redfish/v1/login']);
  });

  it.each([
    ['another host', (port: number) => `http://localhost:${port}/redfish/v1/`],
    ['another port', () => `http://127.0.0.1:${otherPort}/redfish/v1/`],
    ['another scheme', (port: number) => `https://127.0.0.1:${port}/redfish/v1/`],
    ['a protocol-relative host', (port: number) => `//localhost:${port}/redfish/v1/`],
  ])('does not follow a redirect to %s', async (_name, target) => {
    redirectTo = target(Number(process.env.SIM_REDFISH_PORT));
    await expect(probeRedfishServiceRoot('127.0.0.1')).resolves.toBe(false);
    expect(paths).toEqual(['/redfish/v1/']);
    expect(securePaths).toEqual([]);
    expect(otherPaths).toEqual([]);
  });

  it('warns once, with both origins and no path, when a redirect leaves the BMC', async () => {
    vi.resetModules();
    vi.mocked(logWarning).mockClear();
    const fresh = await import('../redfish-ping');
    const port = Number(process.env.SIM_REDFISH_PORT);
    for (let attempt = 0; attempt < 2; attempt++) {
      paths.length = 0;
      redirectTo = `http://127.0.0.1:${otherPort}/redfish/v1/?session=1`;
      await expect(fresh.probeRedfishServiceRoot('127.0.0.1')).resolves.toBe(false);
    }
    expect(vi.mocked(logWarning).mock.calls).toEqual([
      [
        `Redfish probe of BMC 127.0.0.1 stopped at a redirect from http://127.0.0.1:${port} to http://127.0.0.1:${otherPort}; the BMC is reported unreachable`,
      ],
    ]);
  });

  it.each([
    [10, true],
    [11, false],
  ])('after %i redirects to a 401 treats the service root as reachable=%s', async (count, expected) => {
    redirectsLeft = count;
    status = 401;
    await expect(probeRedfishServiceRoot('127.0.0.1')).resolves.toBe(expected);
    expect(paths).toHaveLength(11);
  });

  it('gives up when a later hop outlasts the shared 3 s deadline', async () => {
    redirectTo = '/redfish/v1/login';
    hangAfterFirst = true;
    const started = Date.now();
    await expect(probeRedfishServiceRoot('127.0.0.1')).resolves.toBe(false);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(2900);
    expect(elapsed).toBeLessThan(4500);
  }, 10_000);

  it('returns false when nothing listens on the bmc port', async () => {
    process.env.SIM_REDFISH_PORT = '1';
    await expect(probeRedfishServiceRoot('127.0.0.1')).resolves.toBe(false);
  });
});
