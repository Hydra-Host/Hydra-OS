import * as grpc from '@grpc/grpc-js';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tls from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  startAlpnSplitListener,
  type AlpnSplitListener,
  type Http1DropReason,
  type Http1Limits,
} from '../alpn-split-listener';
import { ReloadableTlsServerCredentials, type TlsKeyCertPem } from '../tls-server-credentials';

const opensslAvailable = spawnSync('openssl', ['version']).status === 0;

const identity = (v: Buffer): Buffer => v;
const echo = {
  Echo: {
    path: '/spike.Echo/Echo',
    requestStream: false,
    responseStream: false,
    requestSerialize: identity,
    requestDeserialize: identity,
    responseSerialize: identity,
    responseDeserialize: identity,
  },
};

describe.skipIf(!opensslAvailable)('startAlpnSplitListener', () => {
  let dir: string;
  let first: TlsKeyCertPem;
  let second: TlsKeyCertPem;
  let listener: AlpnSplitListener | null = null;
  let grpcServer: grpc.Server | null = null;

  function selfSigned(name: string): TlsKeyCertPem {
    const res = spawnSync(
      'openssl',
      [
        ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'],
        ...['-keyout', `${name}.key`, '-out', `${name}.pem`, '-days', '2', '-subj', `/CN=${name}`],
        ...['-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'],
      ],
      { cwd: dir },
    );
    if (res.status !== 0) throw new Error('openssl failed');
    return { key: readFileSync(join(dir, `${name}.key`)), cert: readFileSync(join(dir, `${name}.pem`)) };
  }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'alpn-split-'));
    first = selfSigned('first');
    second = selfSigned('second');
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  afterEach(() => {
    listener?.stop();
    grpcServer?.forceShutdown();
    listener = null;
    grpcServer = null;
  });

  const drops: Array<[Http1DropReason, string | null]> = [];

  async function start(httpListener?: http.RequestListener, http1Limits?: Partial<Http1Limits>) {
    drops.length = 0;
    const credentials = new ReloadableTlsServerCredentials(first);
    grpcServer = new grpc.Server({ 'grpc.keepalive_time_ms': 10_000, 'grpc.keepalive_timeout_ms': 5_000 });
    grpcServer.addService(echo, {
      Echo: (call: grpc.ServerUnaryCall<Buffer, Buffer>, cb: grpc.sendUnaryData<Buffer>) => {
        cb(null, Buffer.from(`echo:${call.request.toString()}`));
      },
    } as never);
    listener = await startAlpnSplitListener({
      host: '127.0.0.1',
      port: 0,
      credentials,
      grpcInjector: grpcServer.createConnectionInjector(grpc.ServerCredentials.createInsecure()),
      ...(httpListener === undefined ? {} : { httpListener }),
      ...(http1Limits === undefined ? {} : { http1Limits }),
      onDrop: (reason, route) => drops.push([reason, route]),
    });
    return { credentials, port: listener.port };
  }

  async function grpcCall(port: number, trust: TlsKeyCertPem): Promise<string> {
    const Client = grpc.makeGenericClientConstructor(echo, 'spike.Echo');
    const client = new Client(`127.0.0.1:${port}`, grpc.credentials.createSsl(trust.cert), {
      'grpc.ssl_target_name_override': 'localhost',
    });
    try {
      const reply = await new Promise<Buffer>((resolve, reject) => {
        client.makeUnaryRequest(
          '/spike.Echo/Echo',
          identity,
          identity,
          Buffer.from('hi'),
          (err: grpc.ServiceError | null, v?: Buffer) => (err ? reject(err) : resolve(v as Buffer)),
        );
      });
      return reply.toString();
    } finally {
      client.close();
    }
  }

  function httpGet(port: number, trust: TlsKeyCertPem, path = '/x'): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      https
        .get({ host: '127.0.0.1', port, path, ca: trust.cert, servername: 'localhost' }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
        })
        .on('error', reject);
    });
  }

  const seen: http.RequestListener = (req, res) => {
    res.end(`http1:${req.url}:${req.httpVersion}`);
  };

  it('serves a real gRPC call over h2 and a real HTTP/1.1 request on the same port', async () => {
    const { port } = await start(seen);
    await expect(grpcCall(port, first)).resolves.toBe('echo:hi');
    await expect(httpGet(port, first)).resolves.toEqual({ status: 200, body: 'http1:/x:1.1' });
  });

  it('answers 404 to every HTTP/1.1 request when no listener is given', async () => {
    const { port } = await start();
    await expect(httpGet(port, first, '/api/v1/anything')).resolves.toMatchObject({ status: 404 });
  });

  it('shows the new certificate to new handshakes after a reload, and keeps both protocols working', async () => {
    const { credentials, port } = await start(seen);
    credentials.reload(second);
    const served = await new Promise<string>((resolve, reject) => {
      const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ALPNProtocols: ['h2'] }, () => {
        const cert = [socket.getPeerCertificate().subject.CN].flat().join();
        socket.destroy();
        resolve(cert);
      });
      socket.on('error', reject);
    });
    expect(served).toBe('second');
    await expect(grpcCall(port, second)).resolves.toBe('echo:hi');
    await expect(httpGet(port, second)).resolves.toMatchObject({ status: 200 });
    await expect(httpGet(port, first)).rejects.toThrow();
  });

  function rawHttp1(port: number): Promise<tls.TLSSocket> {
    return new Promise((resolve, reject) => {
      const socket = tls.connect(
        { host: '127.0.0.1', port, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] },
        () => resolve(socket),
      );
      socket.on('error', () => undefined);
      socket.once('error', reject);
    });
  }

  const closed = (socket: tls.TLSSocket): Promise<void> =>
    new Promise((resolve) => (socket.destroyed ? resolve() : socket.once('close', () => resolve())));

  it('closes an HTTP/1.1 client that stays silent past the headers deadline', async () => {
    const { port } = await start(seen, { headersTimeoutMs: 150 });
    const socket = await rawHttp1(port);
    await closed(socket);
    expect(drops).toEqual([['headers-timeout', null]]);
  });

  it('closes an HTTP/1.1 client that sends only part of the headers', async () => {
    const { port } = await start(seen, { headersTimeoutMs: 150 });
    const socket = await rawHttp1(port);
    socket.write('GET /x HTTP/1.1\r\nHost: a\r\nX-Slow: ');
    await closed(socket);
  });

  it('closes a keep-alive socket after the idle timeout', async () => {
    const { port } = await start(seen, { keepAliveTimeoutMs: 150 });
    const socket = await rawHttp1(port);
    socket.write('GET /x HTTP/1.1\r\nHost: a\r\n\r\n');
    await new Promise((r) => socket.once('data', r));
    await closed(socket);
  });

  it('drops HTTP/1.1 sockets beyond the cap, and still serves gRPC', async () => {
    const { port } = await start(seen, { maxSockets: 1 });
    const kept = await rawHttp1(port);
    const dropped = await rawHttp1(port);
    await closed(dropped);
    expect(kept.destroyed).toBe(false);
    await expect(grpcCall(port, first)).resolves.toBe('echo:hi');
    kept.destroy();
  });

  it('closes open HTTP/1.1 sockets on stop(): idle ones at once, busy ones after the grace period', async () => {
    let release: (() => void) | undefined;
    const slow: http.RequestListener = (req, res) => {
      if (req.url === '/hang') release = () => res.end('late');
      else res.end('ok');
    };
    const { port } = await start(slow, { stopGraceMs: 200 });
    const idle = await rawHttp1(port);
    const busy = await rawHttp1(port);
    busy.write('GET /hang HTTP/1.1\r\nHost: a\r\n\r\n');
    await new Promise((r) => setTimeout(r, 100));
    expect(release).toBeDefined();
    listener?.stop();
    await Promise.all([closed(idle), closed(busy)]);
  });

  /** Streams a chunk every `everyMs` for `totalMs`, then ends. */
  const trickle =
    (everyMs: number, totalMs: number): http.RequestListener =>
    (_req, res) => {
      res.write('chunk');
      const started = Date.now();
      const timer = setInterval(() => {
        if (Date.now() - started >= totalMs) {
          clearInterval(timer);
          res.end('done');
        } else res.write('chunk');
      }, everyMs);
      res.once('close', () => clearInterval(timer));
    };

  it('lets a slow response run past the request deadline while bytes keep flowing', async () => {
    const { port } = await start(trickle(40, 600), { requestTimeoutMs: 150, responseIdleTimeoutMs: 300 });
    const res = await httpGet(port, first);
    expect(res.status).toBe(200);
    expect(res.body.endsWith('done')).toBe(true);
    expect(drops).toEqual([]);
  });

  it('closes a response that stalls past the idle timeout, and reports the route', async () => {
    const stall: http.RequestListener = (_req, res) => {
      res.write('first');
    };
    const { port } = await start(stall, { requestTimeoutMs: 150, responseIdleTimeoutMs: 200 });
    const socket = await rawHttp1(port);
    socket.resume();
    socket.write('GET /stall?secret=1 HTTP/1.1\r\nHost: a\r\n\r\n');
    await closed(socket);
    expect(drops).toEqual([['idle-timeout', 'GET /stall']]);
  });

  it('closes a response that keeps flowing past the total cap', async () => {
    const { port } = await start(trickle(20, 60_000), { responseIdleTimeoutMs: 400, requestTotalCapMs: 300 });
    const socket = await rawHttp1(port);
    socket.on('data', () => undefined);
    socket.write('GET /long HTTP/1.1\r\nHost: a\r\n\r\n');
    await closed(socket);
    expect(drops).toEqual([['total-cap', 'GET /long']]);
  });

  it('cuts a request whose body is still incomplete at the request deadline', async () => {
    const readBody: http.RequestListener = (req, res) => {
      req.resume();
      req.on('end', () => res.end('ok'));
    };
    const { port } = await start(readBody, { requestTimeoutMs: 150, responseIdleTimeoutMs: 5_000 });
    const socket = await rawHttp1(port);
    socket.write('POST /up HTTP/1.1\r\nHost: a\r\nContent-Length: 10\r\n\r\nab');
    await closed(socket);
    expect(drops).toEqual([['request-timeout', 'POST /up']]);
  });

  it('destroys a socket whose TLS handshake ends after stop(), without serving it', async () => {
    let served = 0;
    const { port } = await start((_req, res) => {
      served += 1;
      res.end('ok');
    });
    const raw = net.connect(port, '127.0.0.1');
    await new Promise((resolve) => raw.once('connect', resolve));
    await new Promise((resolve) => setTimeout(resolve, 100));
    listener?.stop();
    const secure = tls.connect({ socket: raw, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
    secure.on('error', () => undefined);
    secure.on('secureConnect', () => secure.write('GET /x HTTP/1.1\r\nHost: a\r\n\r\n'));
    await closed(secure);
    expect(served).toBe(0);
  });

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const answerUnread: http.RequestListener = (_req, res) => {
    res.statusCode = 404;
    res.end();
  };
  const postHead = 'POST /x HTTP/1.1\r\nHost: a\r\nContent-Length: 10\r\n\r\n';

  it('closes at the keep-alive timeout, with no idle drop, when the handler never reads the body', async () => {
    const { port } = await start(answerUnread, { keepAliveTimeoutMs: 150, responseIdleTimeoutMs: 400 });
    const socket = await rawHttp1(port);
    socket.resume();
    socket.write(postHead);
    await sleep(60);
    socket.write('0123456789');
    await closed(socket);
    await sleep(600);
    expect(drops).toEqual([]);
  });

  it('leaves no live watcher behind after an unread POST followed by a GET on the same socket', async () => {
    const { port } = await start(answerUnread, { keepAliveTimeoutMs: 5_000, responseIdleTimeoutMs: 100 });
    const socket = await rawHttp1(port);
    socket.resume();
    socket.write(postHead);
    await sleep(50);
    socket.write('0123456789');
    await sleep(100);
    socket.write('GET /y HTTP/1.1\r\nHost: a\r\n\r\n');
    await sleep(100);
    socket.destroy();
    await sleep(500);
    expect(drops).toEqual([]);
  });

  it('still drops a client that stops reading in the middle of a response', async () => {
    const chunk = Buffer.alloc(1024 * 1024, 1);
    const big: http.RequestListener = (_req, res) => {
      let left = 256;
      const pump = (): void => {
        while (left > 0) {
          left -= 1;
          if (!res.write(chunk)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      pump();
    };
    const { port } = await start(big, { responseIdleTimeoutMs: 200 });
    const socket = await rawHttp1(port);
    socket.pause();
    socket.write('GET /big HTTP/1.1\r\nHost: a\r\n\r\n');
    await sleep(1_000);
    expect(drops).toEqual([['idle-timeout', 'GET /big']]);
    socket.resume();
    await closed(socket);
  });

  it('drops a pipelined request as "pipelined", with no silent cut and no timer left behind', async () => {
    const { port } = await start(trickle(20, 400), { responseIdleTimeoutMs: 100, keepAliveTimeoutMs: 100 });
    const socket = await rawHttp1(port);
    socket.resume();
    socket.write('GET /a HTTP/1.1\r\nHost: a\r\n\r\nPOST /b HTTP/1.1\r\nHost: a\r\nContent-Length: 4\r\n\r\nabcd');
    await closed(socket);
    await sleep(500);
    expect(drops).toEqual([['pipelined', 'POST /b']]);
  });

  it('still applies the total cap to a request that follows a finished one on the same socket', async () => {
    const long = trickle(20, 60_000);
    const { port } = await start((req, res) => (req.url === '/two' ? long(req, res) : res.end('fast')), {
      responseIdleTimeoutMs: 400,
      requestTotalCapMs: 300,
    });
    const socket = await rawHttp1(port);
    socket.on('data', () => undefined);
    socket.write('GET /one HTTP/1.1\r\nHost: a\r\n\r\n');
    await sleep(100);
    socket.write('GET /two HTTP/1.1\r\nHost: a\r\n\r\n');
    await closed(socket);
    expect(drops).toEqual([['total-cap', 'GET /two']]);
  });

  it('never runs the handler for a pipelined second request', async () => {
    const seenUrls: string[] = [];
    const { port } = await start((req, res) => {
      seenUrls.push(req.url ?? '');
      req.resume();
      setTimeout(() => res.end('ok'), 100);
    });
    const socket = await rawHttp1(port);
    socket.resume();
    socket.write('GET /a HTTP/1.1\r\nHost: a\r\n\r\nPOST /b HTTP/1.1\r\nHost: a\r\nContent-Length: 4\r\n\r\nabcd');
    await closed(socket);
    await sleep(200);
    expect(seenUrls).toEqual(['/a']);
    expect(drops).toEqual([['pipelined', 'POST /b']]);
  });
});
