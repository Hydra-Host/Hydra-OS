import { getErrorMessage } from '../common/error-utils.js';
import { logWarning } from '../logger/logger.service.js';
import { dhcpLease, leaseRecordSchema } from '../wire/index.js';
import { extractStaticAddresses } from '../zctrl-network/netplan-extract-addresses.js';

// Proves a secret-bearing route's caller IS the device it asks about: the zctrl's own DHCP lease first, then netplan.
// Requires scoped proxy trust (H17): clientIp is req.ip, so trustProxy: true lets X-Forwarded-For forge every check.

export type ObserveEnforceMode = 'observe' | 'enforce';

export type ClientBindingMode = ObserveEnforceMode;

export const CLIENT_BINDING_MODE_ENV = 'BRIDGE_DEVICE_BINDING_MODE';

// observe is an explicit per-zone setting; any other value enforces
export function resolveObserveEnforceMode(envVar: string, env: NodeJS.ProcessEnv = process.env): ObserveEnforceMode {
  return env[envVar]?.trim() === 'observe' ? 'observe' : 'enforce';
}

export function resolveClientBindingMode(env: NodeJS.ProcessEnv = process.env): ClientBindingMode {
  return resolveObserveEnforceMode(CLIENT_BINDING_MODE_ENV, env);
}

// Shown at boot so a zone left in observe mode announces itself rather than being quietly forgotten.
export function describeClientBindingMode(mode: ClientBindingMode): string | null {
  if (mode === 'enforce') return null;
  return (
    `${CLIENT_BINDING_MODE_ENV} is 'observe': device-ownership checks on the per-device initrd, ` +
    'iPXE custom-render and iPXE chain routes are LOGGED BUT NOT ENFORCED: the caller address is not checked, ' +
    "and only the device-record and boot-intent checks still apply. Review the 'WOULD REFUSE' lines, " +
    `then set ${CLIENT_BINDING_MODE_ENV} to 'enforce'.`
  );
}

export interface ClientBindingEvidence {
  readonly bound: boolean;
  /** Why, in a form safe to log and aggregate: no secrets, low cardinality. */
  readonly reason:
    | 'lease-match'
    | 'netplan-match'
    | 'no-lease'
    | 'lease-other-device'
    | 'no-netplan'
    | 'lookup-error'
    | 'unknown-subject'
    | 'own-address'
    // returned by the chain caller binding only; evaluateClientBinding never produces it
    | 'first-boot-unclaimed';
}

export interface ClientBindingDeps {
  /** Raw Redis GET; the lease store's own reader scans every lease, which is wasteful for one IP. */
  readonly getRaw: (key: string, jobId?: string) => Promise<string | null>;
  /** Resolves a MAC to its device id via the device-record pointer, or null when unknown. */
  readonly resolveDeviceIdByMac: (mac: string, jobId: string) => Promise<string | null>;
  /** The device's live netplan YAML, or null. */
  readonly getNetplan: (deviceId: string, jobId: string) => Promise<string | null>;
  /** True for an address of this zone controller; no device holds it. */
  readonly isOwnAddress?: (clientIp: string) => boolean;
}

export interface ClientBindingQuery {
  readonly clientIp: string;
  /** The device the caller is asking about, when it is known by id. */
  readonly deviceId?: string | null;
  /** The MAC the caller is asking about, for a MAC-keyed request (first boot has only this). */
  readonly mac?: string | null;
}

function normalizeMac(value: string): string {
  return value.trim().toLowerCase();
}

async function leaseFor(deps: ClientBindingDeps, clientIp: string, jobId: string) {
  const raw = await deps.getRaw(dhcpLease(clientIp), jobId);
  if (raw === null) return null;
  const parsed = leaseRecordSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) return null;
  // A lease the engine has already aged out proves nothing about who holds the address now.
  if (parsed.data.expiresAt * 1000 <= Date.now()) return null;
  return parsed.data;
}

export async function evaluateClientBinding(
  deps: ClientBindingDeps,
  query: ClientBindingQuery,
  jobId: string,
): Promise<ClientBindingEvidence> {
  const { clientIp } = query;
  if (!clientIp) return { bound: false, reason: 'no-lease' };
  if (deps.isOwnAddress?.(clientIp)) return { bound: false, reason: 'own-address' };

  try {
    const lease = await leaseFor(deps, clientIp, jobId);
    if (lease !== null) {
      // MAC-keyed request: the lease IS the proof. The zctrl issued this address to this MAC, and
      // the caller is asking for that MAC's image from that address.
      if (query.mac) {
        return normalizeMac(lease.mac) === normalizeMac(query.mac)
          ? { bound: true, reason: 'lease-match' }
          : { bound: false, reason: 'lease-other-device' };
      }
      if (query.deviceId) {
        // Resolve the LEASE's MAC to a device rather than trusting any MAC the caller supplied:
        // the two identifiers in a request can name different devices.
        const leaseDeviceId = await deps.resolveDeviceIdByMac(lease.mac, jobId);
        if (leaseDeviceId !== null) {
          return leaseDeviceId === query.deviceId
            ? { bound: true, reason: 'lease-match' }
            : { bound: false, reason: 'lease-other-device' };
        }
      }
    }

    // Fall back to the device's own assigned addresses. Only possible for a device we can name.
    if (query.deviceId) {
      const netplan = await deps.getNetplan(query.deviceId, jobId);
      if (extractStaticAddresses(netplan).some((address) => address.ip === clientIp)) {
        return { bound: true, reason: 'netplan-match' };
      }
      return { bound: false, reason: lease === null ? 'no-lease' : 'no-netplan' };
    }

    return { bound: false, reason: 'no-lease' };
  } catch (error) {
    // A Redis or parse failure must not masquerade as proof of ownership.
    await logWarning(`device binding lookup failed for ${clientIp}: ${getErrorMessage(error)}`, { jobId });
    return { bound: false, reason: 'lookup-error' };
  }
}

// Returns whether to serve. Observe mode always serves and logs one aggregatable line per would-be refusal.
export async function enforceClientBinding(
  evidence: ClientBindingEvidence,
  mode: ClientBindingMode,
  context: { route: string; clientIp: string; subject: string; jobId: string },
): Promise<boolean> {
  if (evidence.bound) return true;
  const verb = mode === 'enforce' ? 'REFUSED' : 'WOULD REFUSE';
  await logWarning(
    `device-binding ${verb} route=${context.route} subject=${context.subject} ` +
      `client=${context.clientIp || '<none>'} reason=${evidence.reason} mode=${mode}`,
    { jobId: context.jobId, appClassName: 'client-device-binding' },
  );
  return mode !== 'enforce';
}
