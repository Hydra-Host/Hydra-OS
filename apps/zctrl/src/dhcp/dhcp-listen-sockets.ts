import type * as dgram from 'node:dgram';

import { getErrorMessage } from '../common/error-utils.js';
import { logDebug } from '../logger/logger.service.js';

import { DHCP_SERVER_PORT } from './broadcast-socket.js';
import { WILDCARD_ADDRESS } from './dhcp-manager-helpers.js';
import type { DhcpLogger } from './dhcp-manager-types.js';
import { PXE_PORT } from './dhcp-options.js';
import type { DhcpEngine } from './dhcp-server.js';

export interface DhcpListenSocketsHost {
  readonly logger: DhcpLogger;
  createSocket(): dgram.Socket;
  isReleased(): boolean;
  serverId(): string;
  onMessage(socket: dgram.Socket, msg: Buffer, rinfo: dgram.RemoteInfo, jobId: string, onPxePort: boolean): void;
}

// The wildcard :67 listener and the :4011 PXE listener.
export class DhcpListenSockets {
  private socket: dgram.Socket | null = null;
  private pxeSocket: dgram.Socket | null = null;

  constructor(private readonly host: DhcpListenSocketsHost) {}

  get listenSocket(): dgram.Socket | null {
    return this.socket;
  }

  get pxeBound(): boolean {
    return this.pxeSocket !== null;
  }

  // Yields each bind for the caller to await in its own frame, keeping the reconcile microtask timing.
  *reconcile(engine: Pick<DhcpEngine, 'mode' | 'servesPxeBoot'>, jobId: string): Generator<Promise<void>> {
    const hasProxy = engine.mode === 'PROXY' || engine.servesPxeBoot();

    // PROXY binds :4011 first (its hot-standby ordering).
    if (engine.mode === 'PROXY' && this.pxeSocket === null) {
      yield this.bindPort(PXE_PORT, jobId);
    }
    const pxeReady = engine.mode !== 'PROXY' || this.pxeSocket !== null;
    if (this.socket === null && pxeReady) {
      yield this.bindPort(DHCP_SERVER_PORT, jobId);
    }
    if (engine.mode === 'PROXY' && this.socket === null && this.pxeSocket !== null) {
      this.unbindPort(PXE_PORT, jobId);
    }
    // Non-PROXY binds :4011 only while :67 is up — a failed :67 bind must never leave an orphan PXE socket.
    if (engine.mode !== 'PROXY' && this.socket !== null && hasProxy && this.pxeSocket === null) {
      yield this.bindPort(PXE_PORT, jobId);
    }
    if (engine.mode !== 'PROXY' && this.socket === null && this.pxeSocket !== null) {
      this.unbindPort(PXE_PORT, jobId);
    }
    if (engine.mode !== 'PROXY' && !hasProxy && this.pxeSocket !== null) {
      this.unbindPort(PXE_PORT, jobId);
    }
  }

  unbindPort(port: number, jobId: string): void {
    const field = port === PXE_PORT ? 'pxeSocket' : 'socket';
    const socket = this[field];
    if (socket !== null) {
      try {
        socket.close();
      } catch (error) {
        void logDebug(`DHCP socket close failed during unbind: ${getErrorMessage(error)}`, { jobId });
      }
      this[field] = null;
    }
  }

  private bindPort(port: number, jobId: string): Promise<void> {
    const socket = this.host.createSocket();
    const onPxePort = port === PXE_PORT;
    socket.on('message', (msg: Buffer, rinfo: dgram.RemoteInfo) => {
      this.host.onMessage(socket, msg, rinfo, jobId, onPxePort);
    });

    return new Promise<void>((resolve) => {
      const onError = (error: Error): void => {
        this.host.logger.error(`DHCP bind failed on ${WILDCARD_ADDRESS}:${port}: ${getErrorMessage(error)}`, {
          jobId,
        });
        try {
          socket.close();
        } catch (closeError) {
          void logDebug(`DHCP socket close failed after bind error: ${getErrorMessage(closeError)}`, { jobId });
        }
        resolve();
      };
      socket.once('error', onError);
      socket.bind(port, WILDCARD_ADDRESS, () => {
        socket.removeListener('error', onError);
        if (this.host.isReleased()) {
          try {
            socket.close();
          } catch (error) {
            void logDebug(`DHCP socket close failed during release: ${getErrorMessage(error)}`, { jobId });
          }
          resolve();
          return;
        }
        try {
          socket.setBroadcast(true);
        } catch (error) {
          this.host.logger.warn(`DHCP setBroadcast failed: ${getErrorMessage(error)}`, { jobId });
        }
        socket.on('error', (error: Error) => {
          this.host.logger.warn(`DHCP socket error: ${getErrorMessage(error)}`, { jobId });
        });
        if (onPxePort) {
          this.pxeSocket = socket;
        } else {
          this.socket = socket;
        }
        this.host.logger.info(`DHCP listening on ${WILDCARD_ADDRESS}:${port} (serverId ${this.host.serverId()})`, {
          jobId,
        });
        resolve();
      });
    });
  }
}
