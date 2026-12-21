import type { NetworkInterface, selfPrimary } from '../zctrl-network/self-network.js';

import type { DhcpLogger, DhcpPrimaryInterface } from './dhcp-manager-types.js';

export class DhcpServerIdentity {
  private id = '';
  private primary: DhcpPrimaryInterface | null = null;

  constructor(
    private readonly resolvePrimary: typeof selfPrimary,
    private readonly resolveInterfaces: () => NetworkInterface[],
    private readonly logger: DhcpLogger,
  ) {}

  get serverId(): string {
    return this.id;
  }

  get primaryInterface(): DhcpPrimaryInterface | null {
    return this.primary;
  }

  // Falls back to the FULL interface set before the first atom maps, so a data-plane-bridge-only
  // host (e.g. br-brokkr) still gets a serverId.
  refresh(served: NetworkInterface[], jobId: string): void {
    const candidates = served.length > 0 ? served : this.resolveInterfaces();
    const resolve = (): NetworkInterface[] => candidates;
    // client-facing first so a lo alias inside a served subnet never becomes the server-id; the
    // unfiltered fallback keeps a br-brokkr-only host deriving one (see the manager's resolveInterfaces).
    const primary = this.resolvePrimary({ clientFacingOnly: true }, resolve) ?? this.resolvePrimary({}, resolve);
    if (primary === null) {
      if (this.id === '') {
        this.logger.warn('DHCP server: no interface IPv4 to derive a server-id', { jobId });
      }
      return;
    }
    const chosen = candidates.find((iface) => iface.ip === primary.ip);
    this.primary = { name: chosen?.name ?? '', ip: primary.ip };
    if (primary.ip !== this.id) {
      const previous = this.id;
      this.id = primary.ip;
      if (previous === '') {
        this.logger.info(`DHCP server-id resolved from primary interface: ${this.id}`, { jobId });
      } else {
        this.logger.info(`DHCP server-id refreshed: ${previous} -> ${this.id}`, { jobId });
      }
    }
  }
}
