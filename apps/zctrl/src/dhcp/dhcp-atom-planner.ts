import { getErrorMessage } from '../common/error-utils.js';
import { logDebug } from '../logger/logger.service.js';
import type { NetworkInterface } from '../zctrl-network/self-network.js';

import { type AtomMappingResult, mapAtomsToEngine } from './dhcp-atom-mapper.js';
import type { DhcpAtomValue } from './dhcp-atom-value.schema.js';
import { atomConfigFingerprint } from './dhcp-manager-helpers.js';
import type { DhcpLogger } from './dhcp-manager-types.js';
import { validateDhcpPoolConsistency } from './dhcp-pool-validation.js';
import { intToIp } from './dhcp.config.js';
import type { SubnetConfig } from './subnet.js';

const ALL_FAIL_WARN_INTERVAL_MS = 60_000;

interface WarnLatch {
  fingerprint: string;
  warnedAt: number;
}

export interface DhcpAtomPlannerHost {
  readonly logger: DhcpLogger;
  resolveInterfaces(): NetworkInterface[];
  nowMs(): number;
}

// `settleFingerprint` is what the commit hands to settle() once it succeeds; null forces a re-map next pass.
export type DhcpAtomPlan =
  | { kind: 'unchanged' }
  | { kind: 'keep' }
  | { kind: 'teardown'; settleFingerprint: string | null }
  | {
      kind: 'build';
      settleFingerprint: string | null;
      fallbackMode: 'AUTHORITATIVE' | 'PROXY';
      networks: AtomMappingResult['networks'];
      relayed: SubnetConfig[];
    };

// Decides what an atom snapshot means for the engine; the manager commits the plan.
export class DhcpAtomPlanner {
  // Stable fingerprint of the last-applied atom config so reconcile only rebuilds on change.
  private lastAtomConfigFingerprint: string | null = null;
  // Rate-limit all-fail pool-validation warnings: single-entry since only the current
  // fingerprint matters. Warn at most once per 60s per fingerprint.
  private allFailWarnedAt: WarnLatch | null = null;
  // Same rate-limit for the duplicate-relay-agent-IP guard, which also keeps the old engine.
  private relayDupWarnedAt: WarnLatch | null = null;
  // Same latch for the mapper's per-atom warnings: a missing interface clears the fingerprint, so
  // every tick re-maps until it returns and would otherwise log the same skip each time.
  private mapWarnedAt: WarnLatch | null = null;

  constructor(private readonly host: DhcpAtomPlannerHost) {}

  settle(fingerprint: string | null): void {
    this.lastAtomConfigFingerprint = fingerprint;
  }

  invalidate(): void {
    this.lastAtomConfigFingerprint = null;
  }

  plan(atoms: ReadonlyMap<string, DhcpAtomValue>, declineBackoffSeconds: number, jobId: string): DhcpAtomPlan {
    // No atoms -> tear down: live OFF transition. Fingerprint uses atoms-only
    // (no interfaces to resolve) so a NIC change while empty is a no-op.
    if (atoms.size === 0) {
      const fingerprint = atomConfigFingerprint(atoms, []);
      if (fingerprint === this.lastAtomConfigFingerprint) {
        void logDebug('DHCP reconcile atom step skipped: unchanged fingerprint', { jobId });
        return { kind: 'unchanged' };
      }
      return { kind: 'teardown', settleFingerprint: fingerprint };
    }

    // Resolve interfaces BEFORE the fingerprint so a live NIC change triggers a remap +
    // rebuild + republish even without an atom edit.
    const interfaces = this.host.resolveInterfaces();

    const fingerprint = atomConfigFingerprint(atoms, interfaces);
    if (fingerprint === this.lastAtomConfigFingerprint) {
      void logDebug('DHCP reconcile atom step skipped: unchanged fingerprint', { jobId });
      return { kind: 'unchanged' };
    }

    const warnNowMs = this.host.nowMs();
    let passWarns: boolean | null = null;
    const latchedWarn = (message: string): void => {
      if (passWarns === null) {
        const prev = this.mapWarnedAt;
        passWarns =
          prev === null || prev.fingerprint !== fingerprint || warnNowMs - prev.warnedAt >= ALL_FAIL_WARN_INTERVAL_MS;
        if (passWarns) this.mapWarnedAt = { fingerprint, warnedAt: warnNowMs };
      }
      if (passWarns) this.host.logger.warn(message, { jobId });
      else void logDebug(message, { jobId });
    };

    let mapping: AtomMappingResult;
    try {
      mapping = mapAtomsToEngine(atoms, interfaces, { warn: latchedWarn }, declineBackoffSeconds);
    } catch (error) {
      this.host.logger.warn(`DHCP atom mapping failed, keeping current engine: ${getErrorMessage(error)}`, { jobId });
      return { kind: 'keep' };
    }

    // No subnets derived from atoms (all skipped/OFF) -> tear down.
    if (mapping.networks.length === 0 && mapping.relayed.length === 0) {
      // Advance the fingerprint only when every atom is genuinely OFF. A non-OFF atom that mapped to
      // nothing means its interface isn't up YET — clear it so its return with the last-good IPs re-maps.
      const allOff = [...atoms.values()].every((a) => a.mode === 'OFF');
      return { kind: 'teardown', settleFingerprint: allOff ? fingerprint : null };
    }

    // Validate PER subnet and DROP a bad one (warn) — a single malformed atom must not block
    // the hot-swap for every other healthy prefix.
    const poolOk = (sc: SubnetConfig): boolean => this.poolOk(sc, jobId);
    const networks = mapping.networks
      .map((net) => ({ ...net, subnets: net.subnets.filter(poolOk) }))
      .filter((net) => net.subnets.length > 0);
    const relayed = mapping.relayed.filter(poolOk);
    const relayAgentIps = new Set<string>();
    for (const subnet of [...networks.flatMap((network) => network.subnets), ...relayed]) {
      const relayAgentIp = subnet.relayAgentIp;
      if (relayAgentIp === undefined) continue;
      if (relayAgentIps.has(relayAgentIp)) {
        // Fingerprint stays unset so a corrected atom is retried next tick; latch the warning
        // like allFailWarnedAt or an unchanged bad config logs every poll tick.
        const nowMs = this.host.nowMs();
        const prev = this.relayDupWarnedAt;
        if (prev === null || prev.fingerprint !== fingerprint || nowMs - prev.warnedAt >= ALL_FAIL_WARN_INTERVAL_MS) {
          this.relayDupWarnedAt = { fingerprint, warnedAt: nowMs };
          this.host.logger.warn(
            `DHCP atom config has duplicate relay agent IP ${relayAgentIp}; keeping current engine`,
            { jobId },
          );
        }
        return { kind: 'keep' };
      }
      relayAgentIps.add(relayAgentIp);
    }
    this.relayDupWarnedAt = null;

    // Every subnet failed -> keep the last-good engine (fingerprint unchanged) so a corrected
    // atom is retried next tick, rather than tearing down live DHCP over a transient bad edit.
    if (networks.length === 0 && relayed.length === 0) {
      const nowMs = this.host.nowMs();
      const prev = this.allFailWarnedAt;
      if (prev === null || prev.fingerprint !== fingerprint || nowMs - prev.warnedAt >= ALL_FAIL_WARN_INTERVAL_MS) {
        this.allFailWarnedAt = { fingerprint, warnedAt: nowMs };
        this.host.logger.warn('DHCP atom pool validation dropped every subnet; keeping current engine', { jobId });
      }
      return { kind: 'keep' };
    }
    // A successful swap means the config is no longer all-fail; clear the latch.
    this.allFailWarnedAt = null;

    // Engine-level mode is only the no-subnet fallback. Deterministic (no SCAN-order
    // dependence): the shared mode when all non-OFF atoms agree, else AUTHORITATIVE.
    const nonOffModes = new Set(
      [...atoms.values()].map((a) => a.mode).filter((m): m is 'AUTHORITATIVE' | 'PROXY' => m !== 'OFF'),
    );
    const fallbackMode: 'AUTHORITATIVE' | 'PROXY' =
      nonOffModes.size === 1 ? ([...nonOffModes][0] ?? 'AUTHORITATIVE') : 'AUTHORITATIVE';

    // Advance the fingerprint only when ALL non-OFF atoms mapped; on partial success clear it
    // so the next reconcile re-maps (mirrors the empty-path logic above).
    const settleFingerprint = mapping.unmappedNonOffCount === 0 ? fingerprint : null;
    return { kind: 'build', settleFingerprint, fallbackMode, networks, relayed };
  }

  private poolOk(sc: SubnetConfig, jobId: string): boolean {
    // Validate EVERY pool, not just pools[0]: a malformed LATER pool must not slip into the
    // engine. Fall back to the string rangeStart/rangeEnd when pools[] is absent.
    const ranges: Array<{ rangeStart: string; rangeEnd: string }> =
      sc.pools && sc.pools.length > 0
        ? sc.pools.map((p) => ({ rangeStart: intToIp(p.start), rangeEnd: intToIp(p.end) }))
        : [{ rangeStart: sc.rangeStart, rangeEnd: sc.rangeEnd }];
    // PROXY subnets never serve addresses, so an empty pool is valid; AUTHORITATIVE ones must
    // still pass validateDhcpPoolConsistency (no pool AND no reservations = nothing to serve).
    const allEmpty = ranges.every((r) => r.rangeStart === '' || r.rangeEnd === '');
    if (allEmpty && sc.mode === 'PROXY') return true;
    if (allEmpty && sc.mode !== 'PROXY') {
      try {
        validateDhcpPoolConsistency({
          rangeStart: '',
          rangeEnd: '',
          subnetMask: sc.subnetMask,
          serverId: sc.serverId,
          reservations: sc.reservations,
          routers: sc.routers,
        });
        return true;
      } catch (error) {
        this.host.logger.warn(
          `DHCP subnet ${sc.serverId}/${sc.subnetMask} dropped from hot-swap: ${getErrorMessage(error)}`,
          { jobId },
        );
        return false;
      }
    }
    try {
      for (const { rangeStart, rangeEnd } of ranges) {
        validateDhcpPoolConsistency({
          rangeStart,
          rangeEnd,
          subnetMask: sc.subnetMask,
          serverId: sc.serverId,
          reservations: sc.reservations,
          routers: sc.routers,
        });
      }
      return true;
    } catch (error) {
      this.host.logger.warn(
        `DHCP subnet (pools ${ranges.map((r) => `${r.rangeStart}-${r.rangeEnd}`).join(', ')}) dropped from hot-swap: ${getErrorMessage(error)}`,
        { jobId },
      );
      return false;
    }
  }
}
