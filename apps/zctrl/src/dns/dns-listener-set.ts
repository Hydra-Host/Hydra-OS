import type * as dgram from 'node:dgram';

import { getErrorMessage } from '../common/error-utils.js';
import { logDebug } from '../logger/logger.service.js';

import { DNS_PORT, type DnsListenerHost, bindTcpListener, bindUdpListener } from './dns-server-listeners.js';
import type { ResolveDeps } from './dns-server-resolve.js';
import type { InterfaceIp } from './interfaces.js';
import type { TcpConn, TcpServer } from './tcp-listener.js';

export type DnsListenerSetHost = Omit<DnsListenerHost, 'liveConnCount' | 'addLiveConn' | 'deleteLiveConn'>;

export interface DnsBindProgress {
  newUdp: number;
  newTcp: number;
}

export class DnsListenerSet {
  private readonly boundUdpIps = new Map<string, dgram.Socket>();
  private readonly boundTcpIps = new Map<string, TcpServer>();
  private readonly failedUdpIps = new Set<string>();
  private readonly failedTcpIps = new Set<string>();
  private readonly liveConns = new Set<TcpConn>();

  constructor(private readonly host: DnsListenerSetHost) {}

  isEmpty(): boolean {
    return this.boundUdpIps.size === 0 && this.boundTcpIps.size === 0;
  }

  unboundIps(entries: readonly InterfaceIp[]): string[] {
    return entries.filter((e) => !this.boundUdpIps.has(e.ip) || !this.boundTcpIps.has(e.ip)).map((e) => e.ip);
  }

  /** Returns null when release lands mid-pass; the caller then closes everything. */
  async bindMissing(
    entries: readonly InterfaceIp[],
    resolveDeps: ResolveDeps,
    jobId: string,
  ): Promise<DnsBindProgress | null> {
    let newUdp = 0;
    for (const entry of entries) {
      if (this.host.isReleased()) return null;
      if (this.boundUdpIps.has(entry.ip)) continue;
      const socket = await bindUdpListener(
        this.listenerHost(),
        entry,
        resolveDeps,
        jobId,
        !this.failedUdpIps.has(entry.ip),
      );
      if (socket !== null) {
        this.boundUdpIps.set(entry.ip, socket);
        this.failedUdpIps.delete(entry.ip);
        newUdp += 1;
      } else {
        this.failedUdpIps.add(entry.ip);
      }
    }

    let newTcp = 0;
    for (const entry of entries) {
      if (this.host.isReleased()) return null;
      if (this.boundTcpIps.has(entry.ip)) continue;
      const server = await bindTcpListener(
        this.listenerHost(),
        entry,
        resolveDeps,
        jobId,
        !this.failedTcpIps.has(entry.ip),
      );
      if (server !== null) {
        this.boundTcpIps.set(entry.ip, server);
        this.failedTcpIps.delete(entry.ip);
        newTcp += 1;
      } else {
        this.failedTcpIps.add(entry.ip);
      }
    }
    return { newUdp, newTcp };
  }

  unbindDeparted(liveIps: ReadonlySet<string>, jobId: string): void {
    for (const [ip, socket] of this.boundUdpIps) {
      if (liveIps.has(ip)) continue;
      try {
        socket.close();
      } catch (error) {
        void logDebug(`DNS UDP socket close failed on ${ip}: ${getErrorMessage(error)}`, { jobId });
      }
      this.boundUdpIps.delete(ip);
      this.failedUdpIps.delete(ip);
      this.host.logger.info(`DNS unbound departed UDP listener on ${ip}:${DNS_PORT}`, { jobId });
    }
    for (const [ip, server] of this.boundTcpIps) {
      if (liveIps.has(ip)) continue;
      try {
        server.close();
      } catch (error) {
        void logDebug(`DNS TCP server close failed on ${ip}: ${getErrorMessage(error)}`, { jobId });
      }
      this.boundTcpIps.delete(ip);
      this.failedTcpIps.delete(ip);
      this.host.logger.info(`DNS unbound departed TCP listener on ${ip}:${DNS_PORT}`, { jobId });
    }
  }

  closeAll(): void {
    for (const socket of this.boundUdpIps.values()) {
      try {
        socket.close();
      } catch (error) {
        void logDebug(`DNS UDP socket close failed during shutdown: ${getErrorMessage(error)}`);
      }
    }
    for (const server of this.boundTcpIps.values()) {
      try {
        server.close();
      } catch (error) {
        void logDebug(`DNS TCP server close failed during shutdown: ${getErrorMessage(error)}`);
      }
    }
    for (const conn of this.liveConns) {
      try {
        conn.destroy();
      } catch (error) {
        void logDebug(`DNS TCP connection destroy failed during shutdown: ${getErrorMessage(error)}`);
      }
    }
    this.liveConns.clear();
    this.boundUdpIps.clear();
    this.boundTcpIps.clear();
    this.failedUdpIps.clear();
    this.failedTcpIps.clear();
  }

  private listenerHost(): DnsListenerHost {
    return {
      ...this.host,
      liveConnCount: () => this.liveConns.size,
      addLiveConn: (conn) => {
        this.liveConns.add(conn);
      },
      deleteLiveConn: (conn) => {
        this.liveConns.delete(conn);
      },
    };
  }
}
