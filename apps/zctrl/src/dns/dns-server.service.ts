import * as dgram from 'node:dgram';
import * as net from 'node:net';

import { createDropLogLatch } from '../common/drop-log-latch.js';
import { getErrorMessage } from '../common/error-utils.js';
import type { BackgroundService } from '../core/lifecycle.port.js';

import type { DnsCache } from './cache.js';
import type { DnsPrefixOverrideAtomValue } from './dns-atom-value.schema.js';
import { buildDnsCache, diffDnsConfig, readNextDnsConfig } from './dns-config-refresh.js';
import type { DnsConfigSource } from './dns-config-source.port.js';
import { DnsListenerSet } from './dns-listener-set.js';
import type { DnsRecordsLookup } from './dns-records-reader.js';
import { DNS_PORT } from './dns-server-listeners.js';
import { type ResolveDeps, buildOwnedNames } from './dns-server-resolve.js';
import {
  type DnsLogger,
  type DnsRecordsReadResult,
  type DnsServerDeps,
  type ForwardFn,
  type ListInterfacesFn,
  defaultLogger,
} from './dns-server-types.js';
import type { DnsConfig } from './dns.config.js';
import { type UpstreamAffinity, forwardQuery, forwardQueryTcp } from './forwarder.js';
import type { InterfaceIp } from './interfaces.js';
import type { TcpServer } from './tcp-listener.js';

export { toDnsLabel } from './dns-label.js';
export { BOOT_HOST_LABEL, buildOwnedNames, isPrivateIpv4, resolveQuery } from './dns-server-resolve.js';
export type { ResolveDeps } from './dns-server-resolve.js';
export type { DnsRecordsReadResult, DnsServerDeps } from './dns-server-types.js';

const FAST_RETRY_MS = 100;

const MAX_FAST_RETRIES = 50;

export class DnsServerService implements BackgroundService {
  readonly name = 'dns_server';

  private config: DnsConfig;
  private readonly baseConfig: DnsConfig;
  private readonly configReader: DnsConfigSource | null;
  private readonly listInterfaces: ListInterfacesFn;
  private readonly forward: ForwardFn;
  private readonly forwardTcp: ForwardFn;
  private readonly hostname: () => string;
  private readonly createSocket: () => dgram.Socket;
  private readonly createTcpServer: () => TcpServer;
  private readonly logger: DnsLogger;
  private cache?: DnsCache;
  private readonly readRecords?: (jobId: string) => Promise<DnsRecordsReadResult | null>;
  private readonly onPrefixOverrides?: (overrides: ReadonlyMap<string, DnsPrefixOverrideAtomValue>) => void;
  private readonly onStop?: () => void | Promise<void>;
  private currentRecordsLookup: DnsRecordsLookup | null = null;
  private currentRecordsDomains: ReadonlySet<string> = new Set();
  private readonly listServedCidrs: () => readonly string[];

  private readonly listeners: DnsListenerSet;

  private bound = false;
  private pendingBinds = false;
  private fastRetryNoProgress = 0;
  private readonly lastUnboundIps = new Set<string>();
  private warnedUnbound = false;

  private readonly affinity: UpstreamAffinity = { udp: -1, tcp: -1 };

  private resolveDeps: ResolveDeps | null = null;
  private readonly dropLog = createDropLogLatch();

  private reconciling = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private timerFastRetry = false;

  private released = false;
  private releaseFn: (() => void) | null = null;

  constructor(deps: DnsServerDeps) {
    this.config = deps.config;
    this.baseConfig = deps.config;
    this.configReader = deps.configReader ?? null;
    this.listInterfaces = deps.listInterfaces ?? ((): InterfaceIp[] => []);
    this.listServedCidrs = deps.listServedCidrs ?? ((): readonly string[] => []);
    this.forward = deps.forward ?? forwardQuery;
    this.forwardTcp = deps.forwardTcp ?? forwardQueryTcp;
    this.hostname = deps.hostname ?? ((): string => this.config.hostname);
    this.createSocket = deps.createSocket ?? ((): dgram.Socket => dgram.createSocket('udp4'));
    this.createTcpServer = deps.createTcpServer ?? ((): TcpServer => net.createServer());
    this.readRecords = deps.readRecords;
    this.onPrefixOverrides = deps.onPrefixOverrides;
    this.onStop = deps.onStop;
    this.logger = deps.logger ?? defaultLogger();
    this.cache = buildDnsCache(this.config);
    this.listeners = new DnsListenerSet({
      logger: this.logger,
      createSocket: () => this.createSocket(),
      createTcpServer: () => this.createTcpServer(),
      isReleased: () => this.released,
      currentResolveDeps: () => this.resolveDeps,
      currentConfig: () => this.config,
    });
  }

  async start(jobId: string): Promise<void> {
    this.released = false;
    const owned = buildOwnedNames(this.hostname(), this.config.ownedDomain, this.config.hostnames);
    this.logger.info(`DNS owned names: ${JSON.stringify([...owned].sort())}`, { jobId });
    this.logger.info(
      `DNS upstreams: ${JSON.stringify(this.config.upstreamResolvers)} (timeoutMs=${this.config.upstreamTimeoutMs}, ttl=${this.config.ttlSeconds}s, cacheSize=${this.config.cacheSize})`,
      { jobId },
    );
    this.logger.info('DNS server starting', { jobId });

    await this.reconcile(owned, jobId);
    this.startReconcileTimer(owned, jobId);

    await new Promise<void>((resolve) => {
      if (this.released) {
        resolve();
        return;
      }
      this.releaseFn = resolve;
    });
  }

  async stop(jobId: string): Promise<void> {
    this.released = true;
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.closeAllSockets();

    if (this.onStop !== undefined) {
      await this.onStop();
    }

    if (this.releaseFn !== null) {
      const release = this.releaseFn;
      this.releaseFn = null;
      release();
    }

    this.logger.info('DNS server stopped', { jobId });
  }

  private startReconcileTimer(owned: Set<string>, jobId: string): void {
    if (this.released) return;
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    const fast = !this.bound || this.pendingBinds;
    this.timerFastRetry = fast;
    const intervalMs = fast ? FAST_RETRY_MS : this.config.pollMs;
    this.pollTimer = setInterval(() => {
      void this.reconcile(owned, jobId).then(() => {
        if (this.pollTimer === null) return;
        const needsFast = !this.bound || this.pendingBinds;
        if (needsFast !== this.timerFastRetry) {
          clearInterval(this.pollTimer);
          this.pollTimer = null;
          this.startReconcileTimer(owned, jobId);
        }
      });
    }, intervalMs);
    this.pollTimer.unref?.();
  }

  private async reconcile(owned: Set<string>, jobId: string): Promise<void> {
    if (this.reconciling || this.released) return;
    this.reconciling = true;
    try {
      await this.maybeRefreshConfig(owned, jobId);
      if (this.readRecords !== undefined) {
        const result = await this.readRecords(jobId);
        this.currentRecordsLookup = result?.lookup ?? null;
        this.currentRecordsDomains = result?.domains ?? new Set();
        if (this.resolveDeps !== null) {
          this.resolveDeps.recordsLookup = this.currentRecordsLookup;
          this.resolveDeps.recordsDomains = this.currentRecordsDomains;
        }
      }
      await this.bindInterfaces(owned, jobId);
    } catch (error) {
      this.logger.warn(`DNS reconcile failed: ${getErrorMessage(error)}`, { jobId });
    } finally {
      this.reconciling = false;
    }
  }

  private async maybeRefreshConfig(owned: Set<string>, jobId: string): Promise<void> {
    if (this.configReader === null) return;

    const newConfig = await readNextDnsConfig(this.configReader, this.baseConfig, jobId, (overrides) =>
      this.onPrefixOverrides?.(overrides),
    );
    if (newConfig === null) return;

    const change = diffDnsConfig(this.config, newConfig);
    if (change === null) return;

    this.logger.info('DNS config changed via atom; applying live reconfiguration', { jobId });

    this.config = newConfig;

    owned.clear();
    for (const name of buildOwnedNames(this.hostname(), newConfig.ownedDomain, newConfig.hostnames)) {
      owned.add(name);
    }

    if (change.cacheParamsChanged) {
      this.cache = buildDnsCache(newConfig);
    } else {
      this.cache?.clear();
    }

    this.affinity.udp = -1;
    this.affinity.tcp = -1;
    this.resolveDeps = null;

    if (change.enabledChanged && !newConfig.enabled) {
      this.closeAllSockets();
    }
    if (change.pollChanged && this.pollTimer !== null) {
      this.startReconcileTimer(owned, jobId);
    }
  }

  private async bindInterfaces(owned: Set<string>, jobId: string): Promise<void> {
    if (!this.config.enabled) return;

    const resolveDeps = this.resolveDeps ?? this.buildResolveDeps(owned, jobId);
    this.resolveDeps = resolveDeps;

    const entries = this.listInterfaces();
    if (entries.length === 0 && this.bound) {
      this.logger.warn('DNS listen-interface set is empty; server will answer no queries until interfaces appear', {
        jobId,
      });
    }
    const liveIps = new Set(entries.map((e) => e.ip));

    this.listeners.unbindDeparted(liveIps, jobId);

    if (this.listeners.isEmpty()) {
      this.bound = false;
    }

    const progress = await this.listeners.bindMissing(entries, resolveDeps, jobId);
    if (progress === null || this.released) {
      this.closeAllSockets();
      return;
    }
    const { newUdp, newTcp } = progress;
    if (newUdp + newTcp > 0) {
      this.bound = true;
      this.warnedUnbound = false;
      this.logger.info(`DNS server bound ${newUdp} UDP + ${newTcp} TCP new listener(s) on :${DNS_PORT}`, { jobId });
    } else if (!this.bound && !this.warnedUnbound) {
      this.warnedUnbound = true;
      this.logger.warn('DNS server found no interfaces to bind yet; will retry next reconcile', { jobId });
    }

    const unboundIps = this.listeners.unboundIps(entries);
    const hasUnbound = unboundIps.length > 0;
    const newPending = unboundIps.some((ip) => !this.lastUnboundIps.has(ip));
    if (!hasUnbound || newUdp + newTcp > 0 || newPending) {
      this.fastRetryNoProgress = 0;
    } else {
      this.fastRetryNoProgress += 1;
    }
    this.lastUnboundIps.clear();
    for (const ip of unboundIps) this.lastUnboundIps.add(ip);
    this.pendingBinds = hasUnbound && this.fastRetryNoProgress < MAX_FAST_RETRIES;
  }

  private closeAllSockets(): void {
    this.listeners.closeAll();

    this.bound = false;
    this.timerFastRetry = false;
    this.pendingBinds = false;
    this.fastRetryNoProgress = 0;
    this.lastUnboundIps.clear();
    this.warnedUnbound = false;
    this.resolveDeps = null;
    this.currentRecordsLookup = null;
    this.currentRecordsDomains = new Set();
  }

  private buildResolveDeps(owned: Set<string>, jobId: string): ResolveDeps {
    return {
      owned,
      authoritativeSuffix: `.${this.config.ownedDomain || 'lan'}`,
      ttlSeconds: this.config.ttlSeconds,
      upstreams: this.config.upstreamResolvers,
      timeoutMs: this.config.upstreamTimeoutMs,
      forward: this.forward,
      forwardTcp: this.forwardTcp,
      cache: this.cache,
      maxTtlSeconds: this.config.maxTtlSeconds,
      affinity: this.affinity,
      logger: this.logger,
      jobId,
      recordsLookup: this.currentRecordsLookup,
      recordsDomains: this.currentRecordsDomains,
      servedCidrs: this.listServedCidrs,
      dropLog: this.dropLog,
    };
  }
}
