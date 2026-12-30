import { getErrorMessage } from '../common/error-utils';
import {
  enforceClientBinding,
  evaluateClientBinding,
  resolveClientBindingMode,
  type ClientBindingDeps,
  type ClientBindingEvidence,
  type ClientBindingMode,
} from '../device-record/client-device-binding';
import type { DeviceRecord } from '../device-record/device-record.schema';
import { isResolveOutcome, type ResolveResult } from '../device-record/device-record.service';
import { logWarning } from '../logger/logger.service';

export const IPXE_CHAIN_CALLER_BINDING = Symbol('IpxeChainCallerBinding');

export type ChainRoute = 'chain' | 'chain-unreachable';

interface ChainCallerQueryBase {
  readonly route: ChainRoute;
  readonly clientIp: string;
}

/** The caller names a MAC and identifiers; nothing is resolved yet. */
export interface NamedChainCallerQuery extends ChainCallerQueryBase {
  readonly kind: 'named';
  /** The MAC the caller names, validated but not stripped of locally-administered MACs: it is the lease subject. */
  readonly mac: string;
  /** The identifiers the route acts on, to find the device when the MAC alone does not. */
  readonly identifiers: Readonly<Record<string, string>>;
}

/** The route has resolved a real device: the caller must be bound to that device. */
export interface DeviceChainCallerQuery extends ChainCallerQueryBase {
  readonly kind: 'device';
  readonly deviceId: string;
  /** The device has no installed OS, rescue boot or network config yet: it is waiting for its first boot. */
  readonly awaitingFirstBoot: boolean;
}

export type ChainCallerQuery = NamedChainCallerQuery | DeviceChainCallerQuery;

/** A device that has not booted yet and has no installed OS, rescue boot or network config of its own. */
export function isAwaitingFirstBoot(record: DeviceRecord): boolean {
  return record.installed_os == null && record.rescue_os == null && !record.netplan;
}

export interface ChainCallerDecision {
  /** The caller's address is the lease holder of the MAC it names (or the netplan address of the device). */
  readonly bound: boolean;
  /** Whether the route may go on: bound, or the mode only observes. */
  readonly allowed: boolean;
}

export type ChainCallerBindingPort = (query: ChainCallerQuery, jobId: string) => Promise<ChainCallerDecision>;

export type ResolveByPointer = (identifiers: Readonly<Record<string, string>>, jobId: string) => Promise<ResolveResult>;

// Both chain routes write state for a MAC the caller names; this proves the caller holds that MAC's lease before any write.
export function createChainCallerBinding(
  deps: ClientBindingDeps,
  resolveByPointer: ResolveByPointer,
  readMode: () => ClientBindingMode = resolveClientBindingMode,
): ChainCallerBindingPort {
  async function evidenceForDevice(query: DeviceChainCallerQuery, jobId: string): Promise<ClientBindingEvidence> {
    const { clientIp, deviceId } = query;
    const byDevice = await evaluateClientBinding(deps, { clientIp, deviceId }, jobId);
    // A lease on a MAC that no device claims yet, for a device that is waiting for its first boot (a machine that
    // is registered by its BMC only), is accepted: the per-device initrd check is what gates its credentials.
    if (!byDevice.bound && byDevice.reason === 'no-netplan' && query.awaitingFirstBoot) {
      return { bound: true, reason: 'first-boot-unclaimed' };
    }
    return byDevice;
  }

  async function evidenceForNamed(query: NamedChainCallerQuery, jobId: string): Promise<ClientBindingEvidence> {
    const { clientIp, mac, identifiers } = query;

    const byMac = await evaluateClientBinding(deps, { clientIp, mac: mac || null }, jobId);
    if (
      byMac.bound ||
      byMac.reason === 'own-address' ||
      byMac.reason === 'lease-other-device' ||
      Object.keys(identifiers).length === 0
    ) {
      return byMac;
    }

    try {
      const record = await resolveByPointer(identifiers, jobId);
      if (isResolveOutcome(record)) return byMac;
      // the route writes state under the MAC it names, so that MAC must belong to the device that proves the caller
      if (identifiers.mac) {
        const namedDevice = await deps.resolveDeviceIdByMac(identifiers.mac, jobId);
        if (namedDevice !== record.id) return byMac;
      }
      const byDevice = await evaluateClientBinding(deps, { clientIp, deviceId: record.id }, jobId);
      return byDevice.bound ? byDevice : byMac;
    } catch (error) {
      await logWarning(`chain caller device lookup failed: ${getErrorMessage(error)}`, {
        jobId,
        appClassName: 'ipxe-chain',
      });
      return byMac;
    }
  }

  const evidenceFor = (query: ChainCallerQuery, jobId: string): Promise<ClientBindingEvidence> =>
    query.kind === 'device' ? evidenceForDevice(query, jobId) : evidenceForNamed(query, jobId);

  return async (query, jobId) => {
    const evidence = await evidenceFor(query, jobId);
    const allowed = await enforceClientBinding(evidence, readMode(), {
      route: query.route,
      clientIp: query.clientIp,
      subject: query.kind === 'device' ? query.deviceId : query.mac || '(no-mac)',
      jobId,
    });
    return { bound: evidence.bound, allowed };
  };
}
