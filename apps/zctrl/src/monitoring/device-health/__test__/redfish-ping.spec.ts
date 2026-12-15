// Pins which Redfish service-root statuses count as reachable, against a local plain-http server.
// The simulated-BMC env routes 127.0.0.1 to that server's port.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { probeRedfishServiceRoot } from '../redfish-ping';

const ENV_KEYS = ['LOCAL_SIMULATION_ENABLED', 'SIM_REDFISH_PORT', 'SIM_BMC_CIDR', 'REDFISH_TLS_VERIFY'];

describe('probeRedfishServiceRoot', () => {
  let server: Server;
  let status = 200;
  let redirectTo: string | null = null;
  let redirectsLeft = 0;
  let hangAfterFirst = false;
  const paths: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    server = createServer((req, res) => {
      paths.push(req.url ?? '');
      if (hangAfterFirst && paths.length > 1) return;
      if (redirectsLeft > 0) {
        redirectsLeft -= 1;
        res.writeHead(302, { location: `/redfish/v1/hop-${paths.length}` });
      } else if (redirectTo !== null && req.url === '/redfish/v1/') {
        res.writeHead(302, { location: redirectTo });
      } else {
        res.writeHead(status);
      }
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    const address: AddressInfo | string | null = server.address();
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
