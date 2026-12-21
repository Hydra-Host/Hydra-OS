import { isIP } from 'node:net';

import { Injectable } from '@nestjs/common';
import { buildEndpoints } from '@repo/agent-channel-server';
import { runWithConcurrency } from '@repo/utils';

import { sleep } from '../../common/async/abortable.js';
import { getErrorMessage } from '../../common/error-utils';

import { stripV4MappedPrefix } from '../../zctrl-network/peer-anchor-resolver';
import { missingZctrlHostnames, subnetMatchEntries } from '../../zctrl-network/zctrl-registry-reader';
import type {
  ConnectionRegistryPort,
  GrpcConfigPort,
  PeerAnchorPort,
  PeerHostsResult,
  SnapshotDiff,
  TopologyBroadcasterLogger,
  ZctrlRegistryReaderPort,
  ZctrlSnapshot,
  ZoneControllerTopologyEndpoint,
} from './topology-broadcaster.types';

export const DEFAULT_POLL_INTERVAL_MS = 30_000;

// Bounds cold-cache anchor probes after a restart, when every session misses at once.
const ANCHOR_RESOLVE_CONCURRENCY = 8;

// buildEndpoints moved to the shared agent-channel package; re-exported for the broadcaster's specs.
export { buildEndpoints };

export function diffTopologySnapshot(prev: ReadonlySet<string> | null, curr: ReadonlySet<string>): SnapshotDiff {
  if (prev !== null && setsEqual(prev, curr)) {
    return { shouldBroadcast: false, added: new Set(), removed: new Set(), logKind: 'unchanged' };
  }
  if (prev === null) {
    return { shouldBroadcast: true, added: new Set(curr), removed: new Set(), logKind: 'initial' };
  }
  return {
    shouldBroadcast: true,
    added: setDifference(curr, prev),
    removed: setDifference(prev, curr),
    logKind: 'change',
  };
}

// Eligibility comes from `liveSnapshot` so a zone controller that left the registry is not reported
// missing.
export async function hostsEntriesForPeer(
  peerIp: string | null,
  snapshot: ZctrlSnapshot,
  anchorResolver: PeerAnchorPort,
  liveSnapshot: ZctrlSnapshot = snapshot,
): Promise<PeerHostsResult> {
  if (!peerIp) return { hostsEntries: [], missingZctrls: [] };
  const clientIp = stripV4MappedPrefix(peerIp);
  if (isIP(clientIp) === 0) return { hostsEntries: [], missingZctrls: [] };

  let entries = subnetMatchEntries(snapshot, clientIp);
  let missingZctrls = missingZctrlHostnames(
    liveSnapshot,
    entries.map(([, hostname]) => hostname),
  );
  if (missingZctrls.length > 0) {
    const anchor = await resolveAnchorSafely(anchorResolver, clientIp);
    if (anchor !== null) {
      entries = subnetMatchEntries(snapshot, clientIp, anchor);
      missingZctrls = missingZctrlHostnames(
        liveSnapshot,
        entries.map(([, hostname]) => hostname),
      );
    }
  }
  return { hostsEntries: entries.map(([ip, hostname]) => ({ ip, hostname })), missingZctrls };
}

async function resolveAnchorSafely(anchorResolver: PeerAnchorPort, clientIp: string): Promise<string | null> {
  try {
    return await anchorResolver.resolve(clientIp);
  } catch {
    return null;
  }
}

@Injectable()
export class TopologyBroadcasterService {
  private lastSnapshot: ReadonlySet<string> | null = null;
  private readonly stickyHostnames = new Set<string>();
  private readonly stickyInterfaces = new Map<string, readonly unknown[]>();
  private stopped = false;
  private readonly stopController = new AbortController();

  constructor(
    private readonly registry: ConnectionRegistryPort,
    private readonly reader: ZctrlRegistryReaderPort,
    private readonly anchorResolver: PeerAnchorPort,
    private readonly grpcConfig: GrpcConfigPort,
    private readonly logger: TopologyBroadcasterLogger,
    private readonly pollIntervalMs: number = DEFAULT_POLL_INTERVAL_MS,
  ) {}

  async runForever(jobId = ''): Promise<void> {
    await this.logger.info('topology broadcaster started', jobId);
    while (!this.stopped) {
      try {
        await this.pollOnce(jobId);
      } catch (error) {
        await this.logger.warning(`topology broadcaster tick failed, will retry: ${getErrorMessage(error)}`, jobId);
      }
      if (this.stopped) break;
      await this.sleepUntilStopped(this.pollIntervalMs);
    }
  }

  stop(): void {
    this.stopped = true;
    this.stopController.abort();
  }

  // aborted by stop(), which clears the timer: a plain sleep would keep the event loop referenced
  // for a full poll interval after Nest's shutdown sweep, which is what stranded the process.
  private async sleepUntilStopped(ms: number): Promise<void> {
    if (this.stopped) return;
    await sleep(ms, this.stopController.signal);
  }

  async pollOnce(jobId: string): Promise<void> {
    const hostnames = await this.reader.getAllZctrlHostnames(jobId);
    if (hostnames.length === 0) {
      await this.logger.warning(
        'topology broadcaster: registry returned empty while this zone controller is live — skipping broadcast',
        jobId,
      );
      return;
    }

    for (const host of hostnames) {
      this.stickyHostnames.add(host);
    }
    const snapshot: ReadonlySet<string> = new Set(this.stickyHostnames);

    const diff = diffTopologySnapshot(this.lastSnapshot, snapshot);
    if (!diff.shouldBroadcast) return;

    this.lastSnapshot = snapshot;

    if (diff.logKind === 'initial') {
      await this.logger.info(
        `topology broadcaster: initial snapshot zone controllers=${formatSorted(snapshot)}; broadcasting to all sessions`,
        jobId,
      );
    } else {
      await this.logger.info(
        `topology broadcaster: fleet grew added=${formatSorted(diff.added)} (total=${formatSorted(snapshot)})`,
        jobId,
      );
    }

    const sortedHostnames = [...snapshot].sort();
    const endpoints = buildEndpoints(sortedHostnames, this.grpcConfig.externalPort);
    const liveSnapshot = await this.reader.getZctrlRegistrySnapshot(jobId);
    for (const [hostname, interfaces] of liveSnapshot) {
      if (interfaces.length > 0) this.stickyInterfaces.set(hostname, interfaces);
    }
    const registrySnapshot = sortedSnapshotFromMap(this.stickyInterfaces);
    await this.broadcast(endpoints, registrySnapshot, liveSnapshot, jobId);
  }

  private async broadcast(
    endpoints: readonly ZoneControllerTopologyEndpoint[],
    registrySnapshot: ZctrlSnapshot,
    liveSnapshot: ZctrlSnapshot,
    jobId: string,
  ): Promise<void> {
    const handles = await this.registry.snapshotSessionHandles();
    const results = await runWithConcurrency(
      handles.map(
        (handle) => () => hostsEntriesForPeer(handle.peerIp, registrySnapshot, this.anchorResolver, liveSnapshot),
      ),
      ANCHOR_RESOLVE_CONCURRENCY,
    );
    let dropped = 0;
    let partial = 0;
    const missing = new Set<string>();
    handles.forEach((handle, i) => {
      const { hostsEntries, missingZctrls } = results[i];
      if (missingZctrls.length > 0) {
        partial += 1;
        for (const hostname of missingZctrls) missing.add(hostname);
      }
      const ok = handle.enqueue({
        topologyUpdate: { bridges: endpoints, hostsEntries },
      });
      if (!ok) dropped += 1;
    });
    if (partial > 0) {
      await this.logger.warning(
        `topology broadcaster: partial hostsEntries for ${partial}/${handles.length} sessions; unresolved zone controllers=${formatSorted(missing)}`,
        jobId,
      );
    }
    if (dropped > 0) {
      await this.logger.debug(
        `topology broadcaster: dropped ${dropped}/${handles.length} pushes due to full queues`,
        jobId,
      );
    }
  }
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) {
    if (!b.has(v)) return false;
  }
  return true;
}

function setDifference(a: ReadonlySet<string>, b: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const v of a) {
    if (!b.has(v)) out.add(v);
  }
  return out;
}

function formatSorted(values: ReadonlySet<string>): string {
  const sorted = [...values].sort();
  return `[${sorted.map((v) => `'${v}'`).join(', ')}]`;
}

function sortedSnapshotFromMap(map: ReadonlyMap<string, readonly unknown[]>): ZctrlSnapshot {
  return [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}
