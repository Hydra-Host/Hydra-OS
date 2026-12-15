import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import * as tls from 'node:tls';

import type { ReloadableTlsServerCredentials } from './tls-server-credentials';

/** The protocols the one TLS port offers: gRPC rides h2, the HTTP routes ride HTTP/1.1. */
export const ALPN_PROTOCOLS = ['h2', 'http/1.1'] as const;

/** How long a client may take to finish the TLS handshake before the socket is dropped. */
const HANDSHAKE_TIMEOUT_MS = 10_000;

/** Why the listener dropped an HTTP/1.1 socket. A keep-alive close and the socket cap are routine and are not reported. */
export type Http1DropReason = 'headers-timeout' | 'request-timeout' | 'idle-timeout' | 'total-cap' | 'pipelined';

/** The deadlines and caps of the HTTP/1.1 side. The sockets are handed in by hand, so Node's own header and request timeouts never run. */
export interface Http1Limits {
  /** A client must finish the request headers within this time of connecting. After the last response only the keep-alive timer runs. */
  readonly headersTimeoutMs: number;
  /** A client must finish sending the request, body included, within this time of its headers. It ends when the request is fully read: it never covers the response. */
  readonly requestTimeoutMs: number;
  /** While a response streams, no byte may be flushed to the client for longer than this, or the socket is dropped. Any progress resets it, so a slow download that moves never dies. */
  readonly responseIdleTimeoutMs: number;
  /** A backstop for one request and its response together, so one stuck socket cannot live forever. */
  readonly requestTotalCapMs: number;
  /** An idle keep-alive socket is closed after this time. */
  readonly keepAliveTimeoutMs: number;
  /** More concurrent HTTP/1.1 sockets than this are dropped at once. */
  readonly maxSockets: number;
  /** On stop(), sockets still serving a request get this long before they are destroyed. */
  readonly stopGraceMs: number;
}

export const DEFAULT_HTTP1_LIMITS: Http1Limits = {
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  responseIdleTimeoutMs: 60_000,
  requestTotalCapMs: 30 * 60_000,
  keepAliveTimeoutMs: 5_000,
  maxSockets: 200,
  stopGraceMs: 2_000,
};

/** What the listener needs from grpc-js's connection injector. TLS is already ended, so it takes the clear socket. */
export interface ConnectionInjectorLike {
  injectConnection(connection: Socket): void;
}

export interface AlpnSplitListenerOptions {
  readonly host: string;
  readonly port: number;
  readonly credentials: ReloadableTlsServerCredentials;
  /** Takes the h2 sockets: the grpc-js server, with insecure credentials because TLS is already ended. */
  readonly grpcInjector: ConnectionInjectorLike;
  /** Answers every other socket, over HTTP/1.1. Omitted: every request answers 404. */
  readonly httpListener?: http.RequestListener;
  /** Overrides of DEFAULT_HTTP1_LIMITS. */
  readonly http1Limits?: Partial<Http1Limits>;
  /** Called when the listener drops a socket for a deadline or a cap. `route` is `METHOD path` of the request in flight, never a query, header or body; null before the headers. */
  readonly onDrop?: (reason: Http1DropReason, route: string | null) => void;
}

export interface AlpnSplitListener {
  readonly port: number;
  /** Stops accepting and drops the HTTP/1.1 connections; the grpc-js shutdown drains the h2 sessions. */
  stop(): void;
}

const notFound: http.RequestListener = (_req, res) => {
  res.statusCode = 404;
  res.end();
};

/** One TLS port for two protocols: it ends TLS, then hands the clear socket to grpc-js for h2 and to an HTTP/1.1 server otherwise. */
// A renewed leaf reaches new handshakes through setSecureContext; established connections are untouched.
export async function startAlpnSplitListener(options: AlpnSplitListenerOptions): Promise<AlpnSplitListener> {
  const limits: Http1Limits = { ...DEFAULT_HTTP1_LIMITS, ...options.http1Limits };
  const httpServer = http.createServer();
  const appListener = options.httpListener ?? notFound;
  // httpServer is never listen()ed, so Node does not track its sockets or run its timeouts: do both here.
  interface SocketState {
    busy: boolean;
    route: string | null;
    timer: NodeJS.Timeout | null;
    idle: NodeJS.Timeout | null;
    cap: NodeJS.Timeout | null;
  }
  const sockets = new Map<Socket, SocketState>();
  let stopped = false;

  const drop = (socket: Socket, reason: Http1DropReason, route?: string): void => {
    options.onDrop?.(reason, route ?? sockets.get(socket)?.route ?? null);
    socket.destroy();
  };

  const clearTimers = (state: SocketState): void => {
    for (const key of ['timer', 'idle', 'cap'] as const) {
      const handle = state[key];
      if (handle !== null) (key === 'idle' ? clearInterval : clearTimeout)(handle);
      state[key] = null;
    }
  };

  /** Replaces the one deadline timer. A null reason is a routine close and is not reported. */
  const arm = (socket: Socket, ms: number, reason: Http1DropReason | null): void => {
    const state = sockets.get(socket);
    if (state === undefined) return;
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = setTimeout(() => (reason === null ? socket.destroy() : drop(socket, reason)), ms);
    state.timer.unref();
  };

  // While the response streams: drop the socket when no byte has left it for responseIdleTimeoutMs. Bytes that left are
  // those written minus those still queued, so a client that stopped reading counts as stalled.
  const watchResponse = (socket: Socket, state: SocketState): void => {
    if (state.idle !== null) clearInterval(state.idle);
    const flushed = (): number => socket.bytesWritten - socket.writableLength;
    let last = flushed();
    let lastProgressAt = Date.now();
    state.idle = setInterval(
      () => {
        const now = flushed();
        if (now !== last) {
          last = now;
          lastProgressAt = Date.now();
        } else if (Date.now() - lastProgressAt >= limits.responseIdleTimeoutMs) {
          drop(socket, 'idle-timeout');
        }
      },
      Math.max(10, Math.floor(limits.responseIdleTimeoutMs / 4)),
    );
    state.idle.unref();
  };

  const track = (socket: Socket): void => {
    if (sockets.size >= limits.maxSockets) {
      socket.destroy();
      return;
    }
    sockets.set(socket, { busy: false, route: null, timer: null, idle: null, cap: null });
    socket.once('close', () => {
      const state = sockets.get(socket);
      if (state) clearTimers(state);
      sockets.delete(socket);
    });
    arm(socket, limits.headersTimeoutMs, 'headers-timeout');
    httpServer.emit('connection', socket);
  };

  httpServer.on('request', (req, res) => {
    const socket = req.socket;
    const state = sockets.get(socket);
    if (state === undefined) return;
    const route = `${req.method} ${(req.url ?? '').split('?')[0]}`;
    // The timers and the route are per socket, so one request at a time. No supported client pipelines; one that does is
    // cut before the app handler sees it: the app listener is called from here, and only for a socket that is not busy.
    if (state.busy) {
      drop(socket, 'pipelined', route);
      return;
    }
    state.busy = true;
    state.route = route;
    // The request deadline ends when the request is fully read; from then on only the idle timeout and the cap apply.
    arm(socket, limits.requestTimeoutMs, 'request-timeout');
    state.cap = setTimeout(() => drop(socket, 'total-cap'), limits.requestTotalCapMs);
    state.cap.unref();
    let requestDone = false;
    let responseClosed = false;
    const done = (): void => {
      // A handler may answer without reading the body: the request then ends after the response closed.
      if (requestDone || responseClosed || state.timer === null) return;
      requestDone = true;
      clearTimeout(state.timer);
      state.timer = null;
      watchResponse(socket, state);
    };
    req.once('end', done);
    // A request without a body is complete as soon as its headers are parsed, and never emits 'end' unread.
    process.nextTick(() => {
      if (req.complete) done();
    });
    res.once('close', () => {
      responseClosed = true;
      clearTimers(state);
      state.busy = false;
      state.route = null;
      if (!socket.destroyed) arm(socket, limits.keepAliveTimeoutMs, null);
    });
    appListener(req, res);
  });
  const tlsServer = tls.createServer({
    ...options.credentials._getSecureContextOptions(),
    ALPNProtocols: [...ALPN_PROTOCOLS],
    handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
  });

  tlsServer.on('secureConnection', (socket) => {
    // A handshake that ended after stop() belongs to a client that raced the shutdown: nothing may serve it.
    if (stopped) {
      socket.destroy();
      return;
    }
    if (socket.alpnProtocol === 'h2') options.grpcInjector.injectConnection(socket);
    else track(socket);
  });
  // A failed handshake is the client's problem; without a listener the event would be an unhandled error.
  tlsServer.on('tlsClientError', () => undefined);

  const watcher = (context: tls.SecureContextOptions | null): void => {
    if (context !== null) tlsServer.setSecureContext(context);
  };
  options.credentials._addWatcher(watcher);

  try {
    await new Promise<void>((resolve, reject) => {
      tlsServer.once('error', reject);
      tlsServer.listen(options.port, options.host, () => {
        tlsServer.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    options.credentials._removeWatcher(watcher);
    throw error;
  }

  return {
    port: (tlsServer.address() as AddressInfo).port,
    stop: (): void => {
      stopped = true;
      options.credentials._removeWatcher(watcher);
      tlsServer.close();
      for (const [socket, state] of sockets) if (!state.busy) socket.end();
      const grace = setTimeout(() => {
        for (const socket of sockets.keys()) socket.destroy();
      }, limits.stopGraceMs);
      grace.unref();
    },
  };
}
