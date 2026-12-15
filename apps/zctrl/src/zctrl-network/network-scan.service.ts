import { Injectable, Logger } from '@nestjs/common';
import * as http from 'node:http';
import * as https from 'node:https';
import { networkInterfaces } from 'node:os';
import { getErrorMessage } from '../common/error-utils';

import { isRecord, type ScanFailureReason as RegistryScanFailureReason } from '@repo/utils';

import { CommandFailed, CommandTimeout, run } from '../common/process/run-command';
import { ipmiPingWithRetry } from '../oob/ipmi/ping';
import { type BmcCoordinates, redfishProbeCoordinates } from '../redfish/bmc-coordinates.js';
import {
  buildRedfishConfig,
  isTlsCertVerificationError,
  redfishRejectUnauthorized,
  redfishTlsVerificationFailureHint,
  warnRedfishTlsVerificationDisabledOnce,
} from '../redfish/redfish.config.js';
import { APP_CLASS_NAME, IPMI_PING_ATTEMPTS, IPMI_PING_BACKOFF_SECONDS } from './network-scan-constants';
import {
  parseArpAnOutput,
  parseIpNeighbourJson,
  parseNmapArpXml,
  parseNmapGreppableOutput,
} from './network-scan-parsers';
import { getNetworkConfig, type NetworkConfig } from './network.config';
import { computeScanBudgetMs, discoveryTimeoutSeconds } from './scan-budget';
import { cidrContains, tryParseCidr } from './scan-cidr';

export {
  normalizeMac,
  parseArpAnOutput,
  parseIpNeighbourJson,
  parseNmapArpXml,
  parseNmapGreppableOutput,
} from './network-scan-parsers';
export { computeScanBudgetMs, discoveryTimeoutSeconds } from './scan-budget';
export { cidrContains, tryParseCidr } from './scan-cidr';

const SCAN_FAILED_MESSAGE = 'scan failed';

const probeLogger = new Logger(APP_CLASS_NAME);
let warnedTlsVerificationFailure = false;
function warnRedfishTlsVerificationFailureOnce(host: string): void {
  if (warnedTlsVerificationFailure) return;
  warnedTlsVerificationFailure = true;
  probeLogger.warn(redfishTlsVerificationFailureHint(host));
}

// the zone controller names only the reasons it can tell apart; the hub keys remedy text off the
// code, shows the error verbatim, and owns the reason vocabulary and remedies in its registry
export type ScanFailureReason = Extract<
  RegistryScanFailureReason,
  'discovery_timeout' | 'nmap_failed' | 'subnet_too_broad' | 'bridge_failed'
>;

export class NetworkScanError extends Error {
  constructor(
    message: string,
    readonly reason: ScanFailureReason,
  ) {
    super(message);
    this.name = 'NetworkScanError';
  }
}

export class NetworkScanValidationError extends NetworkScanError {
  constructor(message: string) {
    super(message, 'bridge_failed');
    this.name = 'NetworkScanValidationError';
  }
}

export class NetworkScanTimeoutError extends NetworkScanError {
  constructor(message: string) {
    super(message, 'discovery_timeout');
    this.name = 'NetworkScanTimeoutError';
  }
}

export interface HostResult {
  mac: string;
  ipmi: boolean;
  redfish: boolean;
}

export interface SubnetScanResultInternal {
  errored: boolean;
  results: Map<string, HostResult>;
  errorMessage: string | null;
  errorReason: ScanFailureReason | null;
}

export interface SubnetScanOutput {
  errored: boolean;
  results: Record<string, HostResult>;
  // both present only on an errored subnet; the hub shows the text and classifies the failure by the code
  error?: string;
  reason?: ScanFailureReason;
}

export interface RunResultLike {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type Runner = (cmd: readonly string[], timeoutSeconds?: number) => Promise<RunResultLike>;

export interface NetworkScanDeps {
  runner?: Runner;
  ipmiPingFn?: (ip: string) => Promise<boolean>;
  redfishCheckFn?: (ip: string) => Promise<boolean>;
  localIpsProvider?: (network: string) => Set<string>;
  gatewayIpProvider?: (network: string) => Promise<string | null>;
  nmapDiscover?: (network: string) => Promise<string[]>;
  config?: NetworkConfig;
}

function redfishProbe(ip: string, coords: BmcCoordinates, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    // same transport pick as defaultRedfishRequester; the request shapes differ too much to share a client
    const isHttps = coords.protocol === 'https';
    const transport = isHttps ? https : http;
    const rejectUnauthorized = isHttps && redfishRejectUnauthorized();
    if (isHttps && !rejectUnauthorized)
      warnRedfishTlsVerificationDisabledOnce((m) => probeLogger.warn(m), `${ip}:${coords.port}`);
    const req = transport.request(
      {
        host: ip,
        port: coords.port,
        path: '/redfish/v1/',
        method: 'GET',
        timeout: timeoutMs,
        ...(isHttps ? { rejectUnauthorized } : {}),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(false);
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          try {
            const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve(isRecord(body) && 'RedfishVersion' in body);
          } catch {
            resolve(false);
          }
        });
        res.on('error', () => resolve(false));
      },
    );
    req.on('timeout', () => req.destroy(new Error('redfish request timed out')));
    req.on('error', (err) => {
      if (rejectUnauthorized && isTlsCertVerificationError(err))
        warnRedfishTlsVerificationFailureOnce(`${ip}:${coords.port}`);
      resolve(false);
    });
    req.end();
  });
}

@Injectable()
export class NetworkScanService {
  private readonly logger = new Logger(APP_CLASS_NAME);
  private readonly jobId: string;
  private readonly config: NetworkConfig;
  private readonly runner: Runner;
  private readonly ipmiPingFn: (ip: string) => Promise<boolean>;
  private readonly redfishCheckFn: (ip: string) => Promise<boolean>;
  private readonly localIpsProvider: (network: string) => Set<string>;
  private readonly gatewayIpProvider: (network: string) => Promise<string | null>;
  private readonly nmapDiscover: (network: string) => Promise<string[]>;

  constructor(jobId = '', deps: NetworkScanDeps = {}) {
    this.jobId = jobId;
    this.config = deps.config ?? getNetworkConfig();
    this.runner = deps.runner ?? (async (cmd, timeoutSeconds) => run(cmd, timeoutSeconds ?? 10));
    this.ipmiPingFn =
      deps.ipmiPingFn ??
      ((ip: string): Promise<boolean> =>
        ipmiPingWithRetry(ip, {
          port: this.config.ipmiPort,
          timeout: this.config.ipmiTimeoutMs / 1000,
          jobId: this.jobId,
          maxAttempts: IPMI_PING_ATTEMPTS,
          // short: retries cover packet loss, not a BMC that needs time to come up
          backoffSeconds: IPMI_PING_BACKOFF_SECONDS,
        }));
    this.redfishCheckFn = deps.redfishCheckFn ?? ((ip: string): Promise<boolean> => this.checkRedfish(ip));
    this.localIpsProvider = deps.localIpsProvider ?? ((network: string): Set<string> => this.getLocalIps(network));
    this.gatewayIpProvider =
      deps.gatewayIpProvider ?? ((network: string): Promise<string | null> => this.getGatewayIp(network));
    this.nmapDiscover = deps.nmapDiscover ?? ((network: string): Promise<string[]> => this.discoverHosts(network));
  }

  private logTag(): string {
    return `[${APP_CLASS_NAME}]${this.jobId ? ` job=${this.jobId}` : ''}`;
  }

  scanBudgetMs(subnet: string): number | null {
    return computeScanBudgetMs(subnet, this.config);
  }

  async scanNetworks(subnets: string[]): Promise<Record<string, SubnetScanOutput>> {
    try {
      this.logger.log(
        `Starting network scan for ${subnets.length} subnet(s): ${JSON.stringify(subnets)} ${this.logTag()}`,
      );

      this.logger.debug(`Validating CIDR subnet notations ${this.logTag()}`);
      const validationError = this.validateCidrSubnets(subnets);
      if (validationError !== null) {
        this.logger.error(`Subnet validation failed: ${validationError} ${this.logTag()}`);
        throw new NetworkScanValidationError(validationError);
      }

      this.logger.debug(`All subnets validated successfully ${this.logTag()}`);

      this.logger.debug(`Starting parallel subnet scanning ${this.logTag()}`);
      const settled = await Promise.allSettled(subnets.map((subnet) => this.scanSingleSubnet(subnet)));

      const output: Record<string, SubnetScanOutput> = {};
      subnets.forEach((subnet, idx) => {
        const outcome = settled[idx];
        if (outcome === undefined || outcome.status === 'rejected') {
          const message =
            outcome !== undefined && outcome.status === 'rejected' ? getErrorMessage(outcome.reason) : 'missing result';
          this.logger.error(`Subnet ${subnet} scan failed: ${message} ${this.logTag()}`);
          output[subnet] = { errored: true, results: {}, error: message, reason: 'bridge_failed' };
          return;
        }
        const result = outcome.value;
        const hostResults: Record<string, HostResult> = {};
        for (const [ip, host] of result.results) {
          hostResults[ip] = { mac: host.mac, ipmi: host.ipmi, redfish: host.redfish };
        }
        output[subnet] = result.errored
          ? {
              errored: true,
              results: hostResults,
              error: result.errorMessage ?? SCAN_FAILED_MESSAGE,
              reason: result.errorReason ?? 'bridge_failed',
            }
          : { errored: false, results: hostResults };
      });

      const deviceCount = Object.values(output)
        .filter((net) => !net.errored)
        .reduce((acc, net) => acc + Object.keys(net.results).length, 0);
      this.logger.log(`Network scan completed successfully - discovered ${deviceCount} devices ${this.logTag()}`);

      return output;
    } catch (e) {
      if (e instanceof NetworkScanValidationError) throw e;
      const msg = getErrorMessage(e);
      this.logger.error(`Network scan operation failed: ${msg} ${this.logTag()}`);
      throw new NetworkScanError(`Network scan failed: ${msg}`, 'bridge_failed');
    }
  }

  private validateCidrSubnets(subnets: string[]): string | null {
    for (const subnet of subnets) {
      this.logger.debug(`Validating CIDR notation for subnet: ${subnet} ${this.logTag()}`);
      const parsed = tryParseCidr(subnet);
      if (parsed === null) {
        const errorMsg = `Invalid CIDR notation '${subnet}': '${subnet}' does not appear to be an IPv4 or IPv6 network`;
        this.logger.debug(`CIDR validation failed: ${errorMsg} ${this.logTag()}`);
        return errorMsg;
      }
      this.logger.debug(`Subnet ${subnet} validated successfully ${this.logTag()}`);
    }

    this.logger.debug(`All ${subnets.length} subnets passed CIDR validation ${this.logTag()}`);
    return null;
  }

  private async scanSingleSubnet(subnet: string): Promise<SubnetScanResultInternal> {
    this.logger.log(`Starting scan for subnet ${subnet} ${this.logTag()}`);

    try {
      let hosts = await this.nmapDiscover(subnet);

      if (hosts.length === 0) {
        this.logger.debug(`No hosts discovered in ${subnet} ${this.logTag()}`);
        return { errored: false, results: new Map(), errorMessage: null, errorReason: null };
      }

      this.logger.debug(`Discovered ${hosts.length} hosts in ${subnet} ${this.logTag()}`);

      const localIps = this.localIpsProvider(subnet);
      const gatewayIp = await this.gatewayIpProvider(subnet);
      const excluded = new Set(localIps);
      if (gatewayIp !== null) excluded.add(gatewayIp);
      const originalCount = hosts.length;
      hosts = hosts.filter((ip) => !excluded.has(ip));

      if (excluded.size > 0) {
        const removedCount = originalCount - hosts.length;
        if (removedCount > 0) {
          this.logger.log(
            `Removed ${removedCount} infrastructure IP(s) from results (local: ${JSON.stringify([...localIps].sort())}, gateway: ${gatewayIp ?? 'unknown'}) ${this.logTag()}`,
          );
        }
      }

      if (hosts.length === 0) {
        this.logger.debug(`No hosts remaining after local IP filtering in ${subnet} ${this.logTag()}`);
        return { errored: false, results: new Map(), errorMessage: null, errorReason: null };
      }

      const macMap = await this.resolveMacs(hosts, subnet);

      const [ipmiMap, redfishMap] = await Promise.all([
        this.checkBatch(hosts, this.ipmiPingFn, 'IPMI'),
        this.checkBatch(hosts, this.redfishCheckFn, 'Redfish'),
      ]);

      const results = new Map<string, HostResult>();
      for (const ip of hosts) {
        results.set(ip, {
          mac: macMap[ip] ?? '',
          ipmi: ipmiMap[ip] ?? false,
          redfish: redfishMap[ip] ?? false,
        });
      }

      this.logger.log(`Subnet ${subnet} scan complete: ${results.size} hosts ${this.logTag()}`);

      return { errored: false, results, errorMessage: null, errorReason: null };
    } catch (e) {
      const msg = getErrorMessage(e);
      if (e instanceof NetworkScanTimeoutError) {
        this.logger.error(`Subnet ${subnet} timed out: ${msg} ${this.logTag()}`);
      } else {
        this.logger.error(`Subnet ${subnet} scan failed: ${msg} ${this.logTag()}`);
      }
      const errorReason = e instanceof NetworkScanError ? e.reason : 'bridge_failed';
      return { errored: true, results: new Map(), errorMessage: msg, errorReason };
    }
  }

  private async discoverHosts(network: string): Promise<string[]> {
    this.logger.debug(`Starting host discovery for ${network} ${this.logTag()}`);

    const cmd: string[] = ['nmap', '-sn', '-n'];
    if (this.config.nmapPrivileged) cmd.push('--send-ip', '-PE');
    // Redfish port must be in the SYN set: unprivileged scans would otherwise never discover a BMC that only answers on a non-standard Redfish port.
    const redfish = buildRedfishConfig();
    const simulatedPorts = redfish.localSimulationEnabled ? [redfish.simRedfishPort] : [];
    const synPorts = [...new Set([22, 80, redfish.realRedfishPort, ...simulatedPorts])];
    cmd.push(`-PS${synPorts.join(',')}`);
    if (this.config.nmapPrivileged) cmd.push('-PU623');
    cmd.push(
      '--min-parallelism',
      String(this.config.nmapMinParallelism),
      '--min-rate',
      String(this.config.nmapMinRate),
      '--max-retries',
      String(this.config.nmapMaxRetries),
      '-oG',
      '-',
      network,
    );

    const parsed = tryParseCidr(network);
    const mask = parsed === null ? 0 : parsed.prefix;
    const timeout = discoveryTimeoutSeconds(mask, this.config.defaultScanTimeout);
    if (timeout === null) {
      throw new NetworkScanError(`scans will not continue: /${mask} is too broad`, 'subnet_too_broad');
    }

    let result: RunResultLike;
    try {
      result = await this.runner(cmd, timeout);
    } catch (e) {
      if (e instanceof CommandTimeout || (e instanceof Error && e.name === 'TimeoutError')) {
        this.logger.error(`Host discovery timed out for ${network} ${this.logTag()}`);
        throw new NetworkScanTimeoutError(`Host discovery timed out for ${network}`);
      }
      if (e instanceof CommandFailed) {
        this.logger.error(`nmap scan failed for ${network}: ${e.stderr} ${this.logTag()}`);
        throw new NetworkScanError(`nmap scan failed: ${e.stderr}`, 'nmap_failed');
      }
      this.logger.error(`nmap scan failed for ${network}: ${getErrorMessage(e)} ${this.logTag()}`);
      throw new NetworkScanError(`nmap scan failed: ${getErrorMessage(e)}`, 'nmap_failed');
    }

    if (result.exitCode !== 0) {
      this.logger.error(`nmap scan failed for ${network}: ${result.stderr} ${this.logTag()}`);
      throw new NetworkScanError(`nmap scan failed: ${result.stderr}`, 'nmap_failed');
    }

    const hosts = parseNmapGreppableOutput(result.stdout);
    this.logger.debug(`Discovered ${hosts.length} hosts in ${network} ${this.logTag()}`);
    return hosts;
  }

  private getLocalIps(network: string): Set<string> {
    const localIps = new Set<string>();
    const targetNetwork = tryParseCidr(network);
    if (targetNetwork === null) return localIps;

    for (const [ifaceName, entries] of Object.entries(networkInterfaces())) {
      // Skip loopback: simulated BMCs may run on lo in local testing and must stay in results.
      if (ifaceName.startsWith('lo')) continue;

      for (const entry of entries ?? []) {
        if (entry.family !== 'IPv4') continue;
        if (cidrContains(targetNetwork, entry.address)) {
          localIps.add(entry.address);
          this.logger.debug(
            `Found local IP ${entry.address} in network ${network} on interface ${ifaceName} ${this.logTag()}`,
          );
        }
      }
    }

    return localIps;
  }

  private async getGatewayIp(network: string): Promise<string | null> {
    const targetNetwork = tryParseCidr(network);
    if (targetNetwork === null) return null;

    let result: RunResultLike;
    try {
      result = await this.runner(['ip', '-j', 'route', 'show', 'default'], 10);
    } catch (e) {
      this.logger.debug(`Failed to read gateways while scanning ${network}: ${getErrorMessage(e)} ${this.logTag()}`);
      return null;
    }

    if (result.exitCode !== 0) {
      this.logger.debug(`Failed to read gateways while scanning ${network}: ${result.stderr} ${this.logTag()}`);
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout || '[]');
    } catch (e) {
      this.logger.debug(
        `Failed to parse ip route output while scanning ${network}: ${getErrorMessage(e)} ${this.logTag()}`,
      );
      return null;
    }
    if (!Array.isArray(parsed)) return null;

    for (const route of parsed) {
      if (!isRecord(route)) continue;
      const gw = typeof route['gateway'] === 'string' ? route['gateway'] : '';
      if (!gw) continue;
      if (cidrContains(targetNetwork, gw)) {
        this.logger.debug(`Resolved gateway ${gw} for subnet ${network} ${this.logTag()}`);
        return gw;
      }
    }
    return null;
  }

  private async resolveMacs(hosts: string[], network: string): Promise<Record<string, string>> {
    const hostsSet = new Set(hosts);
    let macMap: Record<string, string>;
    try {
      // Privileged discovery uses `nmap --send-ip` (no ARP scan) and floods the kernel ARP cache past
      // gc_thresh2, so `ip neighbour` is useless; a pcap-based nmap ARP scan reads MACs off the wire.
      if (this.config.nmapPrivileged) {
        macMap = await this.resolveMacsNmapArp(hostsSet);
      } else {
        macMap =
          process.platform === 'darwin'
            ? await this.resolveMacsDarwin(hostsSet)
            : await this.resolveMacsLinux(hostsSet, network);
      }
    } catch (e) {
      this.logger.error(`MAC resolution failed: ${getErrorMessage(e)} ${this.logTag()}`);
      macMap = {};
    }

    for (const ip of hosts) {
      if (!(ip in macMap)) macMap[ip] = '';
    }

    return macMap;
  }

  private async resolveMacsNmapArp(hostsSet: ReadonlySet<string>): Promise<Record<string, string>> {
    const targets = [...hostsSet];
    if (targets.length === 0) return {};

    const cmd = [
      'nmap',
      '-sn',
      '-n',
      '-PR',
      '--min-parallelism',
      String(this.config.nmapMinParallelism),
      '--min-rate',
      String(this.config.nmapMinRate),
      '--max-retries',
      String(this.config.nmapMaxRetries),
      '-oX',
      '-',
      ...targets,
    ];

    let result: RunResultLike;
    try {
      result = await this.runner(cmd, this.config.defaultScanTimeout);
    } catch (e) {
      const detail = e instanceof CommandFailed ? `(returncode ${e.exitCode}): ${e.stderr}` : getErrorMessage(e);
      this.logger.warn(`nmap ARP MAC scan failed ${detail} ${this.logTag()}`);
      return {};
    }

    if (result.exitCode !== 0) {
      this.logger.warn(`nmap ARP MAC scan failed (returncode ${result.exitCode}): ${result.stderr} ${this.logTag()}`);
      return {};
    }

    return parseNmapArpXml(result.stdout, hostsSet, this.logger, this.jobId);
  }

  private async resolveMacsLinux(hostsSet: Set<string>, network: string): Promise<Record<string, string>> {
    let result: RunResultLike;
    try {
      result = await this.runner(['ip', '-j', 'neighbour', 'show', network], 30);
    } catch (e) {
      if (e instanceof CommandFailed) {
        this.logger.warn(`ip neighbour show failed (returncode ${e.exitCode}): ${e.stderr} ${this.logTag()}`);
        return {};
      }
      this.logger.warn(`ip neighbour show failed: ${getErrorMessage(e)} ${this.logTag()}`);
      return {};
    }

    if (result.exitCode !== 0) {
      this.logger.warn(`ip neighbour show failed (returncode ${result.exitCode}): ${result.stderr} ${this.logTag()}`);
      return {};
    }

    try {
      return parseIpNeighbourJson(result.stdout, hostsSet, this.logger, this.jobId);
    } catch (e) {
      this.logger.warn(`Failed to parse ip neighbour output: ${getErrorMessage(e)} ${this.logTag()}`);
      return {};
    }
  }

  private async resolveMacsDarwin(hostsSet: Set<string>): Promise<Record<string, string>> {
    let result: RunResultLike;
    try {
      result = await this.runner(['arp', '-an'], 30);
    } catch (e) {
      this.logger.warn(`arp -an failed: ${getErrorMessage(e)} ${this.logTag()}`);
      return {};
    }

    if (result.exitCode !== 0) {
      this.logger.warn(`arp -an failed (returncode ${result.exitCode}): ${result.stderr} ${this.logTag()}`);
      return {};
    }

    return parseArpAnOutput(result.stdout, hostsSet, this.logger, this.jobId);
  }

  private async checkRedfish(ip: string): Promise<boolean> {
    for (const coords of redfishProbeCoordinates(ip)) {
      if (await redfishProbe(ip, coords, this.config.redfishTimeoutMs)) return true;
    }
    return false;
  }

  private async checkBatch(
    hosts: string[],
    checkFn: (ip: string) => Promise<boolean>,
    label: string,
  ): Promise<Record<string, boolean>> {
    const maxConcurrent = this.config.maxConcurrentScans;
    const results: Record<string, boolean> = {};

    for (let i = 0; i < hosts.length; i += maxConcurrent) {
      const batch = hosts.slice(i, i + maxConcurrent);
      const settled = await Promise.allSettled(batch.map((ip) => checkFn(ip)));

      batch.forEach((ip, idx) => {
        const outcome = settled[idx];
        if (outcome !== undefined && outcome.status === 'fulfilled') {
          results[ip] = outcome.value;
        } else {
          const reason =
            outcome !== undefined && outcome.status === 'rejected' ? getErrorMessage(outcome.reason) : 'missing result';
          this.logger.debug(`${label} check failed for ${ip}: ${reason} ${this.logTag()}`);
          results[ip] = false;
        }
      });
    }

    return results;
  }
}

export function createNetworkScanService(jobId = '', deps: NetworkScanDeps = {}): NetworkScanService {
  return new NetworkScanService(jobId, deps);
}
