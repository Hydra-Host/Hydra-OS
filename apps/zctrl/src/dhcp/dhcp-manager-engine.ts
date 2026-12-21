import type { DhcpAtomPlan } from './dhcp-atom-planner.js';
import type { DhcpLogger } from './dhcp-manager-types.js';
import { DhcpEngine } from './dhcp-server.js';
import type { LeaseStore } from './lease-store/lease-store.js';
import type { PxeObserver } from './pxe-decision.js';

export interface DhcpEngineBuildDeps {
  readonly logger: DhcpLogger;
  readonly now?: () => number;
  readonly leaseStore?: LeaseStore;
}

// Seeds peer state from the old engine so peer-opt-54 SELECTING REQUESTs aren't dropped
// in the window before the next reconcile refreshes them.
export function buildPlannedEngine(
  plan: Extract<DhcpAtomPlan, { kind: 'build' }>,
  oldEngine: DhcpEngine | null,
  deps: DhcpEngineBuildDeps,
  pxeObserver: PxeObserver,
  jobId: string,
): DhcpEngine {
  const engine = DhcpEngine.fromSubnets(
    { mode: plan.fallbackMode, networks: plan.networks, relayed: plan.relayed },
    deps.now,
    deps.leaseStore,
    {
      warn: (message) => deps.logger.warn(message, { jobId }),
      error: (message) => deps.logger.error(message, { jobId }),
    },
    pxeObserver,
  );
  if (oldEngine !== null) {
    engine.setPeerServerIds(oldEngine.getPeerServerIds());
    engine.setPeerDnsIp(oldEngine.getPeerDnsIp());
  }
  return engine;
}
