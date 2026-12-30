import type * as dgram from 'node:dgram';

import { isPrivateIpv4 } from '../common/device-network-source.js';
import { getErrorMessage } from '../common/error-utils.js';
import { logDebug } from '../logger/logger.service.js';

import { type ResolveDeps, resolveQuery } from './dns-server-resolve.js';
import type { DnsLogger } from './dns-server-types.js';
import type { DnsConfig } from './dns.config.js';
import type { InterfaceIp } from './interfaces.js';
import { truncateForUdp } from './protocol.js';
import { type TcpConn, type TcpServer, handleTcpConnection } from './tcp-listener.js';

export const DNS_PORT = 53;
const TCP_BACKLOG = 32;

// Mutable service state is read through these getters at the moment it is used, never captured at bind time.
export interface DnsListenerHost {
  readonly logger: DnsLogger;
  createSocket(): dgram.Socket;
  createTcpServer(): TcpServer;
  isReleased(): boolean;
  currentResolveDeps(): ResolveDeps | null;
  currentConfig(): DnsConfig;
  liveConnCount(): number;
  addLiveConn(conn: TcpConn): void;
  deleteLiveConn(conn: TcpConn): void;
}

export function bindUdpListener(
  host: DnsListenerHost,
  entry: InterfaceIp,
  resolveDeps: ResolveDeps,
  jobId: string,
  logFailure = true,
): Promise<dgram.Socket | null> {
  const listenIp = entry.ip;
  const socket = host.createSocket();

  socket.on('message', (msg: Buffer, rinfo: dgram.RemoteInfo) => {
    const deps = host.currentResolveDeps() ?? resolveDeps;
    void handleUdpMessage(host, socket, msg, rinfo, listenIp, deps);
  });

  return new Promise<dgram.Socket | null>((resolve) => {
    const onError = (error: Error): void => {
      if (logFailure) {
        host.logger.error(`DNS bind failed on ${entry.interface} ${listenIp}:${DNS_PORT}: ${getErrorMessage(error)}`, {
          jobId,
        });
      }
      try {
        socket.close();
      } catch (closeError) {
        void logDebug(`DNS socket close failed after bind error: ${getErrorMessage(closeError)}`, { jobId });
      }
      resolve(null);
    };
    socket.once('error', onError);
    socket.bind(DNS_PORT, listenIp, () => {
      socket.removeListener('error', onError);
      if (host.isReleased()) {
        try {
          socket.close();
        } catch (error) {
          void logDebug(`DNS socket close failed during release: ${getErrorMessage(error)}`, { jobId });
        }
        resolve(null);
        return;
      }
      socket.on('error', (error: Error) => {
        host.logger.warn(`DNS socket error on ${listenIp}: ${getErrorMessage(error)}`, { jobId });
      });
      host.logger.info(`DNS listening on ${entry.interface} ${listenIp}:${DNS_PORT}`, { jobId });
      if (!isPrivateIpv4(listenIp)) {
        host.logger.warn(
          `DNS bound to non-private IP ${entry.interface} ${listenIp}; expected an isolated provisioning subnet — verify :53 is firewalled`,
          { jobId },
        );
      }
      resolve(socket);
    });
  });
}

export function bindTcpListener(
  host: DnsListenerHost,
  entry: InterfaceIp,
  resolveDeps: ResolveDeps,
  jobId: string,
  logFailure = true,
): Promise<TcpServer | null> {
  const listenIp = entry.ip;
  const server = host.createTcpServer();

  server.on('connection', (conn: TcpConn) => {
    if (host.isReleased()) {
      conn.destroy();
      return;
    }
    if (host.liveConnCount() >= host.currentConfig().tcpMaxConnections) {
      host.logger.warn(`DNS TCP connection limit reached on ${listenIp}; dropping connection`, { jobId });
      conn.destroy();
      return;
    }
    host.addLiveConn(conn);
    conn.on('close', () => {
      host.deleteLiveConn(conn);
    });
    const connListenIp = conn.localAddress ?? listenIp;
    handleTcpConnection(conn, {
      resolve: (q, ip) => resolveQuery(q, ip, host.currentResolveDeps() ?? resolveDeps, conn.remoteAddress ?? ''),
      listenIp: connListenIp,
      maxMessageBytes: host.currentConfig().tcpMaxMessageBytes,
      idleTimeoutMs: host.currentConfig().tcpIdleTimeoutMs,
      maxQueriesPerConn: host.currentConfig().tcpMaxQueriesPerConn,
      logger: host.logger,
      jobId,
    });
  });

  return new Promise<TcpServer | null>((resolve) => {
    let bound = false;
    server.on('error', (error: Error) => {
      if (bound) {
        host.logger.warn(`DNS TCP server error on ${listenIp}: ${getErrorMessage(error)}`, { jobId });
        return;
      }
      if (logFailure) {
        host.logger.error(
          `DNS TCP bind failed on ${entry.interface} ${listenIp}:${DNS_PORT}: ${getErrorMessage(error)}`,
          { jobId },
        );
      }
      try {
        server.close();
      } catch (closeError) {
        void logDebug(`DNS TCP server close failed after bind error: ${getErrorMessage(closeError)}`, { jobId });
      }
      resolve(null);
    });
    server.listen(DNS_PORT, listenIp, TCP_BACKLOG, () => {
      if (host.isReleased()) {
        try {
          server.close();
        } catch (error) {
          void logDebug(`DNS TCP server close failed during release: ${getErrorMessage(error)}`, { jobId });
        }
        resolve(null);
        return;
      }
      bound = true;
      host.logger.info(`DNS TCP listening on ${entry.interface} ${listenIp}:${DNS_PORT}`, { jobId });
      resolve(server);
    });
  });
}

async function handleUdpMessage(
  host: DnsListenerHost,
  socket: dgram.Socket,
  msg: Buffer,
  rinfo: dgram.RemoteInfo,
  listenIp: string,
  resolveDeps: ResolveDeps,
): Promise<void> {
  try {
    const resolved = await resolveQuery(msg, listenIp, resolveDeps, rinfo.address);
    if (resolved !== null) {
      const response = truncateForUdp(resolved);
      socket.send(response, rinfo.port, rinfo.address, (error) => {
        if (error) {
          host.logger.warn(`DNS send to ${rinfo.address}:${rinfo.port} failed: ${getErrorMessage(error)}`, {
            jobId: resolveDeps.jobId,
          });
        }
      });
    }
  } catch (error) {
    host.logger.warn(`DNS message handling failed: ${getErrorMessage(error)}`, { jobId: resolveDeps.jobId });
  }
}
