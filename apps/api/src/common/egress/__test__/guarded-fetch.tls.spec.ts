// Proves the HTTPS path of the guarded fetch, the only scheme of production: the certificate check on the hostname, SNI,
// the Host header, and the address rule on the connected socket. Setup: TLS servers on loopback with fixture certificates.
import { readFileSync } from 'node:fs';
import { createServer, type ServerOptions } from 'node:https';
import path from 'node:path';
import tls, { type TLSSocket } from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EgressPolicy } from '../egress-policy';
import { createGuardedFetch, type GuardedFetchLimits } from '../guarded-fetch';
import {
  closeServers,
  DISCOVERY,
  HOST,
  listenOnLoopback,
  LOOPBACK,
  loopbackPolicy,
  refusalOf,
} from './guarded-fetch-test-kit';

const LIMITS: GuardedFetchLimits = { connectTimeoutMs: 2_000, totalTimeoutMs: 4_000, maxResponseBytes: 1024 };

const fixture = (name: string) => readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const TRUSTED: ServerOptions = {
  key: fixture('idp-example-test-trusted-key.txt'),
  cert: fixture('idp-example-test-trusted.crt'),
};
const UNTRUSTED: ServerOptions = {
  key: fixture('idp-example-test-untrusted-key.txt'),
  cert: fixture('idp-example-test-untrusted.crt'),
};

interface Seen {
  servername: string | false | undefined;
  host: string | undefined;
  url: string | undefined;
}

let defaultAuthorities: string[] = [];

async function listen(options: ServerOptions, status = 200, headers: Record<string, string> = {}) {
  const seen: Seen[] = [];
  const port = await listenOnLoopback(
    createServer(options, (req, res) => {
      const socket = req.socket as TLSSocket;
      seen.push({ servername: socket.servername, host: req.headers.host, url: req.url });
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end('{"issuer":"ok"}');
    }),
  );
  return { port, seen };
}

const fetchFrom = (port: number, host = HOST, overrides: Partial<EgressPolicy> = {}) =>
  createGuardedFetch({
    policy: loopbackPolicy(port, overrides),
    limits: LIMITS,
    resolve: () => Promise.resolve([LOOPBACK]),
  })(DISCOVERY, `https://${host}:${port}/.well-known/openid-configuration`);

beforeAll(() => {
  defaultAuthorities = tls.getCACertificates('default');
  tls.setDefaultCACertificates([...defaultAuthorities, fixture('idp-example-test-trusted.crt')]);
});

afterAll(() => {
  tls.setDefaultCACertificates(defaultAuthorities);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeServers();
});

describe('createGuardedFetch over TLS', () => {
  it('connects to the checked address with the hostname as the TLS server name and the Host header', async () => {
    const { port, seen } = await listen(TRUSTED);

    const response = await fetchFrom(port);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ issuer: 'ok' });
    expect(seen).toEqual([{ servername: HOST, host: `${HOST}:${port}`, url: '/.well-known/openid-configuration' }]);
  });

  it('refuses a certificate that no trusted authority signed', async () => {
    const { port, seen } = await listen(UNTRUSTED);

    const refusal = await refusalOf(fetchFrom(port));

    expect(refusal.reason).toBe('transport');
    expect(refusal.detail).toContain('self-signed certificate');
    expect(seen).toEqual([]);
  });

  it('refuses a trusted certificate that does not name the host', async () => {
    const { port, seen } = await listen(TRUSTED);

    const refusal = await refusalOf(fetchFrom(port, 'other.example.test'));

    expect(refusal.reason).toBe('transport');
    expect(refusal.detail).toContain("does not match certificate's altnames");
    expect(seen).toEqual([]);
  });

  it('checks the certificate when the environment turns the check off for the process', async () => {
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    const { port, seen } = await listen(UNTRUSTED);

    expect((await refusalOf(fetchFrom(port))).reason).toBe('transport');
    expect(seen).toEqual([]);
  });

  it('skips the certificate check only under the dev and CI bypass', async () => {
    const { port } = await listen(UNTRUSTED);

    await expect(fetchFrom(port, HOST, { allowAll: true, allowHttp: true })).resolves.toMatchObject({ status: 200 });
  });

  it('refuses a redirect', async () => {
    const { port } = await listen(TRUSTED, 302, { location: 'https://169.254.169.254/latest/meta-data/' });

    expect((await refusalOf(fetchFrom(port))).reason).toBe('redirect');
  });

  it('refuses the connection when the address of the socket is denied after the lookup passed', async () => {
    const { port, seen } = await listen(TRUSTED);
    const isDeniedAddress = vi.fn<(address: string) => boolean>().mockReturnValueOnce(false).mockReturnValue(true);

    const refusal = await refusalOf(fetchFrom(port, HOST, { isDeniedAddress }));

    expect(refusal).toEqual({ reason: 'address', detail: 'the connection reached 127.0.0.1' });
    expect(isDeniedAddress.mock.calls).toEqual([['127.0.0.1'], ['127.0.0.1']]);
    expect(seen).toEqual([]);
  });
});
