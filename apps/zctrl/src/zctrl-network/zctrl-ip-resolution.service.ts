import { createSocket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { getErrorMessage } from '../common/error-utils';

import { URL } from 'node:url';

import { Injectable } from '@nestjs/common';
import { ipInCidr } from '@repo/utils';

import { getLogger } from '../logger/logger.service';

import { discoverIpv4Interfaces, type NetworkInterface } from './self-network';

export {
  classifyInterfaceType,
  deriveDefaultPool,
  discoverIpv4Interfaces,
  isClientFacingName,
  resolveServiceInterfaces,
  selfInterfaces,
  selfPrimary,
  type NetworkInterface,
  type PoolRange,
  type SelfInterfaceOptions,
  type SelfPrimaryInterface,
} from './self-network';

const DEFAULT_ZCTRL_URL = 'https://brokkr.lan';

export class ZctrlIpResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZctrlIpResolutionError';
  }
}

export interface AppConfigProvider {
  readonly zctrlUrl: string | null;
}

export interface NetplanAddressExtractor {
  extract(netplanYaml: string): string[];
}

export interface DeviceZctrlIp {
  ip: string;
  authoritative: boolean;
}

export interface ZctrlIpResolutionDeps {
  jobId?: string;
  appConfig?: AppConfigProvider;
  netplanAddressExtractor: NetplanAddressExtractor;
  interfaceDiscovery?: () => NetworkInterface[];
  egressSourceIpFn?: (targetIp: string) => Promise<string | null>;
  requestClientIpProvider?: (() => string | null) | null;
  hostnameResolver?: ((hostname: string) => Promise<string> | string) | null;
}

export function egressSourceIp(targetIp: string): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = createSocket('udp4');
    let done = false;
    const finish = (result: string | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch (error) {
        void getLogger().debug(`Egress probe socket close failed: ${getErrorMessage(error)}`);
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), 1000);
    socket.on('error', () => finish(null));
    try {
      socket.connect(1, targetIp, () => {
        try {
          finish(socket.address().address);
        } catch {
          finish(null);
        }
      });
    } catch {
      finish(null);
    }
  });
}

@Injectable()
export class ZctrlIpResolutionService {
  readonly jobId: string;
  private readonly appConfig: AppConfigProvider;
  private readonly netplanAddressExtractor: NetplanAddressExtractor;
  private readonly interfaceDiscovery: () => NetworkInterface[];
  private readonly egressSourceIpFn: (targetIp: string) => Promise<string | null>;
  private readonly requestClientIpProvider: (() => string | null) | null;
  private readonly hostnameResolver: ((hostname: string) => Promise<string> | string) | null;

  constructor(deps: ZctrlIpResolutionDeps) {
    this.jobId = deps.jobId ?? '';
    this.appConfig = deps.appConfig ?? { zctrlUrl: null };
    this.netplanAddressExtractor = deps.netplanAddressExtractor;
    this.interfaceDiscovery = deps.interfaceDiscovery ?? discoverIpv4Interfaces;
    this.egressSourceIpFn = deps.egressSourceIpFn ?? egressSourceIp;
    this.requestClientIpProvider = deps.requestClientIpProvider ?? null;
    this.hostnameResolver = deps.hostnameResolver ?? null;
  }

  async getZctrlIpForDevice(netplanYaml: string): Promise<string> {
    return (await this.resolveZctrlIpForDevice(netplanYaml)).ip;
  }

  async getZctrlIpForHostsFile(): Promise<string> {
    return (await this.resolveZctrlIpForDevice(null)).ip;
  }

  // Authoritative only when the IP was derived from this device (netplan overlap, direct membership, route probe).
  async resolveZctrlIpForDevice(netplanYaml: string | null): Promise<DeviceZctrlIp> {
    try {
      const interfaces = this.discoverLiveInterfaces();
      for (const deviceAddr of this.extractDeviceAddresses(netplanYaml)) {
        for (const iface of interfaces) {
          if (ipInCidr(deviceAddr, iface.network)) {
            void getLogger().debug(
              `Device address ${deviceAddr} overlaps zone controller interface ${iface.name} (${iface.ip}/${networkPrefix(iface.network)}); using ${iface.ip} for hosts file job=${this.jobId}`,
            );
            return { ip: iface.ip, authoritative: true };
          }
        }
      }

      const configured = this.appConfig.zctrlUrl;
      if (configured && configured !== DEFAULT_ZCTRL_URL) {
        void getLogger().debug(`BRIDGE_URL override: ${configured} (bypassing interface logic) job=${this.jobId}`);
        return { ip: await this.resolveZctrlUrlToIp(configured), authoritative: false };
      }

      if (interfaces.length === 0) throw new ZctrlIpResolutionError('No valid network interfaces found');

      const clientIp = this.getRequestContextClientIp();
      if (clientIp && isIP(clientIp) !== 0) {
        const direct = interfaces.find((iface) => ipInCidr(clientIp, iface.network));
        if (direct) {
          void getLogger().debug(`Same-network client: ${clientIp} → ${direct.ip} job=${this.jobId}`);
          return { ip: direct.ip, authoritative: true };
        }
        const srcIp = await this.probeEgressSourceIp(clientIp);
        if (srcIp && interfaces.some((iface) => iface.ip === srcIp)) {
          void getLogger().info(`Layer 3 routed client: ${clientIp} → ${srcIp} job=${this.jobId}`);
          return { ip: srcIp, authoritative: true };
        }
      }

      const primary = interfaces.find((iface) => iface.isPrimary) ?? interfaces[0];
      void getLogger().warning(
        `No device-derived zone controller IP for client ${clientIp ?? 'unknown'}; using primary ${primary.ip} job=${this.jobId}`,
      );
      return { ip: primary.ip, authoritative: false };
    } catch (error) {
      void getLogger().error(
        `Failed to resolve zone controller IP for device: ${getErrorMessage(error)} job=${this.jobId}`,
      );
      return { ip: '127.0.0.1', authoritative: false };
    }
  }

  private discoverLiveInterfaces(): NetworkInterface[] {
    try {
      return this.interfaceDiscovery();
    } catch (error) {
      void getLogger().warning(`Live interface discovery failed: ${getErrorMessage(error)} job=${this.jobId}`);
      return [];
    }
  }

  private extractDeviceAddresses(netplanYaml: string | null): string[] {
    if (!netplanYaml) return [];
    try {
      return this.netplanAddressExtractor.extract(netplanYaml);
    } catch (error) {
      void getLogger().warning(`Device netplan address extraction failed: ${getErrorMessage(error)} job=${this.jobId}`);
      return [];
    }
  }

  private async probeEgressSourceIp(clientIp: string): Promise<string | null> {
    try {
      return await this.egressSourceIpFn(clientIp);
    } catch (error) {
      void getLogger().warning(`Route analysis failed for ${clientIp}: ${getErrorMessage(error)} job=${this.jobId}`);
      return null;
    }
  }

  private async resolveZctrlUrlToIp(zctrlUrl: string): Promise<string> {
    try {
      const hostname = parseUrlHostname(zctrlUrl);
      if (!hostname) {
        void getLogger().warning(`Could not parse hostname from zone controller URL: ${zctrlUrl} job=${this.jobId}`);
        return zctrlUrl;
      }
      if (isIP(hostname) !== 0) {
        void getLogger().debug(`Zone controller URL hostname is already an IP: ${hostname} job=${this.jobId}`);
        return hostname;
      }
      void getLogger().debug(`Resolving FQDN to IP: ${hostname} job=${this.jobId}`);
      const resolved =
        this.hostnameResolver !== null
          ? await this.hostnameResolver(hostname)
          : (await lookup(hostname, { family: 4 })).address;
      void getLogger().info(`Resolved ${hostname} → ${resolved} job=${this.jobId}`);
      return resolved;
    } catch (error) {
      void getLogger().warning(
        `Failed to resolve zone controller URL ${zctrlUrl} to IP: ${getErrorMessage(error)} job=${this.jobId}`,
      );
      return parseUrlHostname(zctrlUrl) ?? zctrlUrl;
    }
  }

  private getRequestContextClientIp(): string | null {
    if (this.requestClientIpProvider === null) return null;
    try {
      return this.requestClientIpProvider();
    } catch {
      return null;
    }
  }
}

export function createZctrlIpResolutionService(deps: ZctrlIpResolutionDeps): ZctrlIpResolutionService {
  return new ZctrlIpResolutionService(deps);
}

function networkPrefix(network: string): string {
  const slash = network.indexOf('/');
  return slash === -1 ? '' : network.slice(slash + 1);
}

function parseUrlHostname(value: string): string | null {
  try {
    const hostname = new URL(value).hostname;
    if (!hostname) return null;
    if (hostname.startsWith('[') && hostname.endsWith(']')) return hostname.slice(1, -1);
    return hostname;
  } catch {
    return null;
  }
}
