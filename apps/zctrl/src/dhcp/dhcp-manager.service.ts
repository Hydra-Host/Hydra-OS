import { getTelemetryMeter } from '@repo/telemetry';

import { getErrorMessage } from '../common/error-utils.js';
import type { BackgroundService } from '../core/lifecycle.port.js';
import { logDebug } from '../logger/logger.service.js';
import type { NetworkInterface } from '../zctrl-network/self-network.js';

import { DHCP_SERVER_PORT } from './broadcast-socket.js';
import { atomServedInterfaceIps, relayedSubnetCidrs } from './dhcp-atom-mapper.js';
import { DhcpAtomPlanner } from './dhcp-atom-planner.js';
import { DhcpListenSockets } from './dhcp-listen-sockets.js';
import { type DhcpManagerDeps, resolveDhcpManagerDeps } from './dhcp-manager-deps.js';
import { buildPlannedEngine } from './dhcp-manager-engine.js';
import { drainLeaseRevocations, refreshPeerDnsIp, refreshPeerServerIds } from './dhcp-manager-maintenance.js';
import { DhcpStandbyTracker } from './dhcp-manager-standby.js';
import { createPxeObserver, registerSubnetGauges } from './dhcp-manager-telemetry.js';
import { DhcpManagerTimers } from './dhcp-manager-timers.js';
import type { DhcpLogger, DhcpServerDeps, DhcpStandbyHealth } from './dhcp-manager-types.js';
import { PXE_PORT } from './dhcp-options.js';
import { PacketSocketSet } from './dhcp-packet-sockets.js';
import { DhcpRequestPipeline } from './dhcp-request-pipeline.js';
import { DhcpServerIdentity } from './dhcp-server-identity.js';
import type { DhcpEngine } from './dhcp-server.js';
import { type DhcpRuntimeConfig, diffRuntimeConfig } from './dhcp.config.js';
import type { PxeObserver } from './pxe-decision.js';
import { ReplySocketSet } from './reply-sockets.js';

export type { DhcpPrimaryInterface, DhcpServerDeps, DhcpStandbyHealth } from './dhcp-manager-types.js';

export class DhcpServerService implements BackgroundService {
  readonly name = 'dhcp_server';

  private config: DhcpRuntimeConfig;
  private readonly deps: DhcpManagerDeps;
  private readonly logger: DhcpLogger;

  private readonly engineRebuilds = getTelemetryMeter('brokkr-bridge').createCounter('brokkr.dhcp.engine_rebuilds', {
    description: 'DHCP engine build/hot-swap/teardown events, by reason',
  });
  private readonly pxeObserver: PxeObserver;

  private readonly identity: DhcpServerIdentity;
  private readonly listenSockets: DhcpListenSockets;
  private readonly packetSockets: PacketSocketSet;
  private readonly pipeline: DhcpRequestPipeline;
  private readonly atomPlanner: DhcpAtomPlanner;
  private readonly standby: DhcpStandbyTracker;
  private readonly timers = new DhcpManagerTimers(
    (jobId) => void this.reconcile(jobId),
    (jobId) => this.pruneLeases(jobId),
  );

  private engine: DhcpEngine | null = null;

  private replySockets: ReplySocketSet | null = null;

  // BPF receive + reply sockets open ONLY on these NICs (IP inside a live atom subnet) — never
  // e.g. the real-LAN uplink, or the zone controller would answer DHCP off-network as a rogue server.
  private servedInterfaceNames = new Set<string>();

  private reconciling = false;
  private hydrated = false;

  private released = false;
  private releaseFn: (() => void) | null = null;

  constructor(deps: DhcpServerDeps) {
    this.config = deps.config;
    this.deps = resolveDhcpManagerDeps(deps);
    this.logger = this.deps.logger;
    this.standby = new DhcpStandbyTracker(this.deps);

    this.identity = new DhcpServerIdentity(
      (opts, discover) => this.deps.resolvePrimary(opts, discover),
      () => this.deps.resolveInterfaces(),
      this.logger,
    );
    this.listenSockets = new DhcpListenSockets({
      logger: this.logger,
      createSocket: () => this.deps.createSocket(),
      isReleased: () => this.released,
      serverId: () => this.identity.serverId,
      onMessage: (socket, msg, rinfo, jobId, onPxePort) =>
        this.pipeline.handleMessage(socket, msg, rinfo, jobId, onPxePort),
    });
    this.packetSockets = new PacketSocketSet(
      (ifname) => this.deps.createPacketSocket(ifname),
      (ifname) => this.deps.resolveIfindex(ifname),
      this.logger,
      (ifindex, ifname, payload, jobId, sourceIp) =>
        this.pipeline.handleAfpacketFrame(ifindex, ifname, payload, jobId, sourceIp),
      () => this.deps.isLeader() && this.hydrated,
      () => this.deps.nowMs(),
    );
    this.pipeline = new DhcpRequestPipeline({
      logger: this.logger,
      packetSockets: this.packetSockets,
      engine: () => this.engine,
      isLeader: () => this.deps.isLeader(),
      hydrated: () => this.hydrated,
      serverId: () => this.identity.serverId,
      servedNames: () => this.servedInterfaceNames,
      nowMs: () => this.deps.nowMs(),
      acceptSource: (address) => this.deps.acceptSource(address),
      listenSocket: () => this.listenSockets.listenSocket,
      replySockets: () => this.replySockets,
    });
    this.atomPlanner = new DhcpAtomPlanner({
      logger: this.logger,
      resolveInterfaces: () => this.deps.resolveInterfaces(),
      nowMs: () => this.deps.nowMs(),
    });

    this.pxeObserver = createPxeObserver({
      logger: this.logger,
      recordPxeDecision: deps.recordPxeDecision,
      recordClientLease: deps.recordClientLease,
    });
    registerSubnetGauges(() => this.engine?.getSubnets() ?? []);
  }

  getServerId(): string {
    return this.identity.serverId;
  }

  // NIC-granular, so a served NIC's other addresses are bound too; each one also receives the unicast
  // sent to its address, and socketFor only ever picks one whose CIDR holds the target.
  private servedInterfaces(): NetworkInterface[] {
    if (this.servedInterfaceNames.size === 0) return [];
    return this.deps.resolveInterfaces().filter((iface) => this.servedInterfaceNames.has(iface.name));
  }

  private refreshServerId(jobId: string): void {
    this.identity.refresh(this.servedInterfaces(), jobId);
  }

  async start(jobId: string): Promise<void> {
    // Per-subnet serverIds are authoritative for opt-54/L2 source; this manager serverId is
    // only a fallback for engine.handle and dgram lookups.
    this.refreshServerId(jobId);

    this.replySockets = new ReplySocketSet(
      this.deps.createReplySocket,
      () => this.servedInterfaces(),
      {
        info: (message) => this.logger.info(message, { jobId }),
        warn: (message) => this.logger.warn(message, { jobId }),
      },
      (socket, msg, rinfo) => this.pipeline.handleMessage(socket, msg, rinfo, jobId, false),
    );

    this.logger.info('DHCP server starting (atoms-only, hot-standby reconcile loop)', { jobId });

    await this.reconcile(jobId);
    if (this.released) return;
    this.timers.arm(this.config, jobId);

    await new Promise<void>((resolve) => {
      if (this.released) {
        resolve();
        return;
      }
      this.releaseFn = resolve;
    });
  }

  async stop(jobId: string): Promise<void> {
    // set before the onStop await so an in-flight reconcile can't resume against a closing client.
    this.released = true;
    this.engine?.setWritesEnabled(false);
    this.hydrated = false;
    this.timers.clearAll();
    this.listenSockets.unbindPort(DHCP_SERVER_PORT, jobId);
    this.listenSockets.unbindPort(PXE_PORT, jobId);
    this.replySockets?.closeAll();
    this.packetSockets.closeAll();

    if (this.deps.onStop !== null) {
      try {
        await this.deps.onStop();
      } catch (error) {
        this.logger.warn(`DHCP server stop hook failed: ${getErrorMessage(error)}`, { jobId });
      }
    }

    if (this.releaseFn !== null) {
      const release = this.releaseFn;
      this.releaseFn = null;
      release();
    }

    this.logger.info('DHCP server stopped', { jobId });
  }

  private async reconcile(jobId: string): Promise<void> {
    if (this.reconciling || this.released) {
      void logDebug(`DHCP reconcile skipped: ${this.reconciling ? 'reconciling' : 'released'}`, { jobId });
      return;
    }
    this.reconciling = true;
    try {
      // Refresh before atom mapping — a host that started with no interfaces
      // (serverId === '') would otherwise stay dormant forever.
      this.refreshServerId(jobId);

      await this.refreshRuntimeConfig(jobId);

      if (this.deps.readAtoms !== null) {
        await this.applyAtomConfig(jobId);
        // Again after mapping: the pre-map call above can only see the global primary, so a fresh
        // served set would otherwise leave the fallback serverId one poll stale.
        this.refreshServerId(jobId);
      } else {
        void logDebug('DHCP reconcile atom step skipped: no reader', { jobId });
      }

      const engine = this.engine;

      if (engine !== null) {
        for (const bind of this.listenSockets.reconcile(engine, jobId)) await bind;
      }

      if (!this.deps.isLeader()) {
        try {
          await this.deps.claimLeadershipIfVacant();
        } catch (error) {
          this.standby.noteClaimFailure(error, jobId);
        }
      }

      const leader = this.deps.isLeader();
      if (leader) this.standby.noteLeader();
      if (leader && !this.hydrated && engine !== null) {
        if (!(await engine.hydrate())) {
          this.standby.noteHydrateStall(jobId);
          if (!this.released) this.timers.scheduleHydrateRetry(jobId);
          return;
        }
        this.hydrated = true;
        this.standby.clearHydrateStall();
        engine.setWritesEnabled(true);
      } else if (!leader && this.hydrated && engine !== null) {
        this.hydrated = false;
        this.standby.clearHydrateStall();
        engine.setWritesEnabled(false);
        engine.resetLeaseState();
        this.logger.info('DHCP server lost leadership; now dropping packets (socket stays bound)', { jobId });
      } else if (!leader) {
        this.standby.clearHydrateStall();
      }

      if (this.replySockets !== null) {
        await this.replySockets.refresh();
      }

      this.packetSockets.reconcile(this.servedInterfaceNames, this.deps.resolveInterfaces(), jobId);

      if (engine !== null) {
        await refreshPeerDnsIp(engine, (id) => this.deps.resolvePeerDnsIp(id), this.logger, jobId);
        await refreshPeerServerIds(engine, (id) => this.deps.resolvePeerServerIds(id), this.logger, jobId);
      }

      // Last in the pass: revocation is not latency-critical, and awaiting it earlier
      // delays socket reconciliation by a tick.
      if (leader && this.hydrated && engine !== null) {
        await drainLeaseRevocations(this.deps.leaseStore, engine, this.logger, jobId);
      }
    } catch (error) {
      this.logger.warn(`DHCP reconcile failed: ${getErrorMessage(error)}`, { jobId });
    } finally {
      this.reconciling = false;
    }
  }

  private pruneLeases(jobId: string): void {
    const engine = this.engine;
    if (engine === null || !this.deps.isLeader() || !this.hydrated) return;
    void engine.pruneLeases().catch((error) => {
      this.logger.warn(`DHCP lease prune failed: ${getErrorMessage(error)}`, { jobId });
    });
  }

  // Absent/unreadable atom keeps the current tuning; interval changes re-arm the live timers.
  private async refreshRuntimeConfig(jobId: string): Promise<void> {
    if (this.deps.readZoneOps === null) return;
    const next = await this.deps.readZoneOps(jobId);
    if (next === null) return;

    const change = diffRuntimeConfig(this.config, next);
    if (change === null) return;

    this.logger.info(
      `DHCP runtime tuning changed via zone atom (leaderPollMs=${next.leaderPollMs}, ` +
        `pruneIntervalMs=${next.pruneIntervalMs}, declineBackoffSeconds=${next.declineBackoffSeconds})`,
      { jobId },
    );
    this.config = change.config;

    // The backoff reaches the engine only through mapAtomsToEngine, which the planner gates on
    // the atom fingerprint — invalidate it so this reconcile pass rebuilds with the new value.
    if (change.declineChanged) {
      this.atomPlanner.invalidate();
    }

    this.timers.rearm(change, jobId);
  }

  private async applyAtomConfig(jobId: string): Promise<void> {
    if (this.deps.readAtoms === null) return;

    const atoms = await this.deps.readAtoms(jobId);
    // Fail-closed: reader error -> keep current engine.
    if (atoms === null) {
      void logDebug('DHCP reconcile atom step skipped: reader error', { jobId });
      return;
    }

    const plan = this.atomPlanner.plan(atoms, this.config.declineBackoffSeconds, jobId);
    if (plan.kind === 'unchanged' || plan.kind === 'keep') return;
    if (plan.kind === 'teardown') {
      this.servedInterfaceNames.clear();
      this.deps.publishAtomServedIps?.([]);
      this.tearDownEngine(jobId);
      this.atomPlanner.settle(plan.settleFingerprint);
      return;
    }
    const { networks, relayed } = plan;
    const oldEngine = this.engine;
    const newEngine = buildPlannedEngine(plan, oldEngine, this.deps, this.pxeObserver, jobId);

    if (this.hydrated) {
      const ok = await newEngine.hydrate();
      if (!ok) {
        this.logger.warn('DHCP atom hot-swap: hydrate failed on new engine, keeping current', { jobId });
        return;
      }
      newEngine.setWritesEnabled(true);
    }

    // Carry decline backoffs, leases and offers AFTER the hydrate await, immediately before the swap: a
    // DECLINE or an ACK during that await mutates the still-live old engine, and no await sits before the swap.
    if (oldEngine !== null) {
      newEngine.carryRuntimeStateFrom(oldEngine);
    }

    this.engineRebuilds.add(1, { reason: this.engine === null ? 'initial' : 'config_change' });
    this.engine = newEngine;
    this.atomPlanner.settle(plan.settleFingerprint);

    // Publish the served-interface set AFTER the successful swap so DNS only binds NICs with
    // a live DHCP engine; the failure paths above keep the prior published set.
    const servedIps = atomServedInterfaceIps(networks);
    this.servedInterfaceNames = new Set(servedIps.map((s) => s.interface));
    const subnets = [...networks.flatMap((network) => network.subnets), ...relayed];
    this.deps.publishAtomServedIps?.(servedIps, relayedSubnetCidrs(subnets));

    const subnetCount = networks.reduce((n, net) => n + net.subnets.length, 0) + relayed.length;
    this.logger.info(
      `DHCP atom hot-swap: rebuilt engine with ${subnetCount} subnet(s) across ${networks.length} interface(s) + ${relayed.length} relayed`,
      { jobId },
    );
  }

  // Live OFF transition: engine null drops packets and PXE unbinds, but :67 stays
  // bound for hot-standby.
  private tearDownEngine(jobId: string): void {
    if (this.engine === null) return;
    this.engineRebuilds.add(1, { reason: 'teardown' });
    this.engine = null;
    this.hydrated = false;
    this.listenSockets.unbindPort(PXE_PORT, jobId);
    this.logger.info('DHCP atom config empty/all-OFF: engine torn down, packets dropped', { jobId });
  }

  getStandbyHealth(): DhcpStandbyHealth {
    const isLeader = this.deps.isLeader();
    return {
      isLeader,
      hydrated: this.hydrated,
      answering: this.engine !== null && isLeader && this.hydrated,
      pxePortBound: this.listenSockets.pxeBound,
      ...this.standby.counters(),
      primaryInterface: this.identity.primaryInterface,
    };
  }
}
