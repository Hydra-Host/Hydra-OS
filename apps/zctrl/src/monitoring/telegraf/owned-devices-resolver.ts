import { createHash } from 'node:crypto';

import {
  KIND_SWITCH,
  hasTelegrafSecretReference,
  isIpLiteral,
  type DeviceSnmpCredentials,
  type SwitchNos,
} from '@repo/monitoring-common';
import { runWithConcurrency } from '@repo/utils';

import {
  ADDRESS_FAMILIES,
  ADDRESS_FAMILY_IPMI,
  extractAddress,
  extractBmcIp,
  type AddressFamily,
} from '../common/active-devices.service';
import { getMonitoringTierTracker, moreSevereTier } from '../common/monitoring-tier';

import { getErrorMessage } from '../../common/error-utils';
import type { OwnedDevice } from './owned-device.types';
import { KIND_PDU, KIND_SERVER } from './owned-device.types';
import { PDU_PROFILES } from './pdu-snmp-profiles';
import type { SnmpProbePort, SnmpProbeTarget } from './snmp-probe';
import { classifySwitchNos } from './switch-nos';
import type {
  ActiveDevicesPort,
  BmcCredentialsLookupPort,
  DiscoveryTiming,
  InfraTargetsPort,
  PduVendorClassifierPort,
  SensorDemotionPort,
  SnmpCredentialsLookupPort,
  TelegrafConfigWriterLogger,
  ZctrlPartitionerPort,
} from './telegraf-config-writer.types';

const TARGET_RESOLVE_CONCURRENCY = 8;
// the hub announces address, role and credential changes, so those are read again on its word; the health
// demotion is a record the zone controllers write themselves, with no announcement, so it alone is still polled
const DEMOTION_REFRESH_MS = 300_000;

export interface ResolvedTarget {
  readonly kind: string;
  readonly bmcIp: string;
  readonly pduProfile: string | null;
  readonly icmpFamilies: readonly AddressFamily[];
  // family -> IP, resolved the same way the zone controller /ping endpoint does, for native telegraf ping.
  readonly icmpAddresses: Partial<Record<AddressFamily, string>>;
  readonly sensorsDisabled: boolean;
  readonly snmp: DeviceSnmpCredentials | null;
  // the device's own SNMP identity was refused, so no credential, not even the shared one, may poll it
  readonly snmpRefused: boolean;
  readonly switchNos: SwitchNos | null;
  readonly internalName: string | null;
  // fingerprint of a server's BMC credentials, so a re-read can tell they changed without keeping them here
  readonly credsDigest: string | null;
}

export interface ResolveTargetDeps {
  readonly credsLookup: BmcCredentialsLookupPort;
  readonly activeDevices: ActiveDevicesPort;
  readonly infraTargets: InfraTargetsPort;
  readonly pduClassifier: PduVendorClassifierPort;
  // Absent = never demoted (mechanism inert until a demotion source is wired).
  readonly sensorDemotion?: SensorDemotionPort;
  readonly snmpCreds?: SnmpCredentialsLookupPort;
  readonly logger: TelegrafConfigWriterLogger;
  readonly jobId: string;
  readonly appClassName: string;
  // Warn-once memory for devices with no scrape target; shared with the caller so a device isn't
  // re-warned every tick. The caller owns pruning of departed devices.
  readonly warnedNoScrapeTarget: Set<string>;
  // device id -> fields already warned about; pruned by device id, which may itself contain ':'
  readonly warnedUnsafeFields: Map<string, Set<string>>;
}

export interface CachedTarget {
  readonly target: ResolvedTarget | null;
  // when the entry is resolved again: after the refresh window, or sooner for one with no target or a failed read
  readonly staleAt: number;
  // when the health demotion was last read, on its own shorter clock
  readonly demotionAt: number;
}

export interface ListOwnedDevicesDeps extends ResolveTargetDeps {
  readonly partitioner: ZctrlPartitionerPort;
  // Resolved device facts by device id, reused across publisher ticks; the caller owns the map.
  readonly targetCache?: Map<string, CachedTarget>;
  // hub-announced changes seen per device; the caller bumps it and drops the device's cached target
  readonly secretsRev?: Map<string, number>;
  // a backstop re-read found the device's address or credentials differ from the last read, with no announcement
  readonly onTargetChanged?: (deviceId: string) => void;
  readonly snmpProbe?: SnmpProbePort;
  readonly timing: DiscoveryTiming;
}

// Servers require sealed BMC creds; PDU/CDU/switch need only the mgmt-only IP (SNMP credentials from the
// device's SNMP secret, CDU creds resolved on demand). Null = no scrape target yet; caller retries next tick.
export async function resolveOwnedTarget(deviceId: string, deps: ResolveTargetDeps): Promise<ResolvedTarget | null> {
  const data = await deps.activeDevices.getCachedDeviceTelemetry(deviceId, deps.jobId);
  const kind = deps.infraTargets.classifyRole(deps.infraTargets.extractRole(data));
  // routers share the switch slug but have no snmp profile, and their mgmt address is not a switch's
  if (data?.device_role === 'Router') return null;

  const icmpFamilies = ADDRESS_FAMILIES.filter(
    (family) => family === ADDRESS_FAMILY_IPMI || (data !== null && extractAddress(data, family) !== null),
  );
  const icmpAddressesFor = (bmcIp: string): Partial<Record<AddressFamily, string>> => {
    const out: Partial<Record<AddressFamily, string>> = {};
    for (const family of icmpFamilies) {
      const ip = family === ADDRESS_FAMILY_IPMI ? bmcIp : extractAddress(data, family);
      if (ip !== null && isIpLiteral(ip)) out[family] = ip;
    }
    return out;
  };
  const sensorsDisabled = deps.sensorDemotion ? await deps.sensorDemotion.isDemoted(deviceId) : false;
  const rawInternalName =
    typeof data?.internal_name === 'string' && data.internal_name.trim() !== '' ? data.internal_name.trim() : null;
  const internalName = await withoutSecretReference(deps, deviceId, 'internal_name', rawInternalName);

  if (kind === KIND_SERVER) {
    const creds = await deps.credsLookup.get(deviceId);
    if (creds === null) return null;
    return {
      kind,
      bmcIp: creds.bmcIp,
      pduProfile: null,
      icmpFamilies,
      icmpAddresses: icmpAddressesFor(creds.bmcIp),
      sensorsDisabled,
      snmp: null,
      snmpRefused: false,
      switchNos: null,
      internalName,
      credsDigest: createHash('sha256').update(`${creds.username}\0${creds.password}`).digest('hex'),
    };
  }

  const bmcIp = data === null ? null : extractBmcIp(data);
  if (bmcIp === null) {
    if (!deps.warnedNoScrapeTarget.has(deviceId)) {
      deps.warnedNoScrapeTarget.add(deviceId);
      await deps.logger.warning(`${kind} device ${deviceId}: no mgmt-only IP in device data; skipping`, {
        appClassName: deps.appClassName,
        jobId: deps.jobId,
      });
    }
    return null;
  }
  deps.warnedNoScrapeTarget.delete(deviceId);

  let snmp: DeviceSnmpCredentials | null = null;
  let snmpRefused = false;
  if ((kind === KIND_SWITCH || kind === KIND_PDU) && deps.snmpCreds) {
    // a failed or unanswered lookup throws to the caller, which keeps the last resolved target and retries
    snmp = await deps.snmpCreds.get(deviceId, data);
    if (snmp !== null && !(await snmpHasNoSecretReference(deps, deviceId, snmp))) {
      snmp = null;
      snmpRefused = true;
    }
  }

  if (kind === KIND_SWITCH) {
    return {
      kind,
      bmcIp,
      pduProfile: null,
      icmpFamilies,
      icmpAddresses: icmpAddressesFor(bmcIp),
      sensorsDisabled,
      snmp,
      snmpRefused,
      switchNos: classifySwitchNos(data),
      internalName,
      credsDigest: null,
    };
  }

  if (kind !== KIND_PDU) {
    return {
      kind,
      bmcIp,
      pduProfile: null,
      icmpFamilies,
      icmpAddresses: icmpAddressesFor(bmcIp),
      sensorsDisabled,
      snmp: null,
      snmpRefused: false,
      switchNos: null,
      internalName,
      credsDigest: null,
    };
  }
  const pduProfile = deps.pduClassifier.classifyPduVendor(data);
  if (pduProfile === null) {
    await deps.logger.warning(
      `PDU device ${deviceId}: model names no known vendor; using the profile its probed SNMP sysObjectID falls under, ICMP only when none matches`,
      { appClassName: deps.appClassName, jobId: deps.jobId },
    );
  }
  return {
    kind,
    bmcIp,
    pduProfile,
    icmpFamilies,
    icmpAddresses: icmpAddressesFor(bmcIp),
    sensorsDisabled,
    snmp,
    snmpRefused,
    switchNos: null,
    internalName,
    credsDigest: null,
  };
}

// telegraf expands @{store:secret} in the rendered file and has no escape for it, so a device-supplied string that
// carries one never leaves the zone controller; the manager rejects the same values. `$` the manager escapes.
async function withoutSecretReference(
  deps: ResolveTargetDeps,
  deviceId: string,
  field: string,
  value: string | null,
): Promise<string | null> {
  if (value === null || !hasTelegrafSecretReference(value)) return value;
  await warnOnce(
    deps,
    deviceId,
    field,
    `device ${deviceId}: ${field} holds a secret-store reference; ignoring it, the device is not collected`,
  );
  return null;
}

async function snmpHasNoSecretReference(
  deps: ResolveTargetDeps,
  deviceId: string,
  snmp: DeviceSnmpCredentials,
): Promise<boolean> {
  const value = snmp.version === '3' ? snmp.v3.user : snmp.community;
  if (!hasTelegrafSecretReference(value)) return true;
  await warnOnce(
    deps,
    deviceId,
    'snmp',
    `device ${deviceId}: SNMP identity holds a secret-store reference; not polling it over SNMP`,
  );
  return false;
}

async function warnOnce(deps: ResolveTargetDeps, deviceId: string, field: string, message: string): Promise<void> {
  const fields = deps.warnedUnsafeFields.get(deviceId) ?? new Set<string>();
  if (fields.has(field)) return;
  fields.add(field);
  deps.warnedUnsafeFields.set(deviceId, fields);
  await deps.logger.warning(message, { appClassName: deps.appClassName, jobId: deps.jobId });
}

export async function listOwnedDevices(deps: ListOwnedDevicesDeps): Promise<OwnedDevice[]> {
  const currentIds = new Set<string>();
  for await (const deviceId of deps.activeDevices.iterActiveDeviceIds(deps.jobId, deps.timing.activeDeviceRescanMs)) {
    currentIds.add(deviceId);
  }
  const perDeviceStores = [
    deps.warnedNoScrapeTarget,
    deps.warnedUnsafeFields,
    ...(deps.targetCache ? [deps.targetCache] : []),
    ...(deps.secretsRev ? [deps.secretsRev] : []),
  ];
  for (const store of perDeviceStores) {
    for (const id of [...store.keys()]) {
      if (!currentIds.has(id)) store.delete(id);
    }
  }

  const now = Date.now();
  const tracker = getMonitoringTierTracker();
  const owned: OwnedDevice[] = [];
  const snmpTargets: SnmpProbeTarget[] = [];
  const readFailures: string[] = [];
  const ownedIds = [...currentIds].filter((deviceId) => deps.partitioner.owns(deviceId));
  // a secret lookup can wait on a hub render, so stale devices resolve side by side rather than in turn
  const targets = await runWithConcurrency(
    ownedIds.map((deviceId) => async (): Promise<ResolvedTarget | null> => {
      // facts (role, addresses, creds, health demotion) change rarely; only the in-memory tier is live
      const cached = deps.targetCache?.get(deviceId);
      // a change announced while a read below is in flight may postdate it, so its result is used once, not kept
      const revBefore = deps.secretsRev?.get(deviceId);
      if (cached !== undefined && now < cached.staleAt) {
        if (cached.target === null || !deps.sensorDemotion || now - cached.demotionAt < DEMOTION_REFRESH_MS) {
          return cached.target;
        }
        const target = { ...cached.target, sensorsDisabled: await deps.sensorDemotion.isDemoted(deviceId) };
        if (deps.secretsRev?.get(deviceId) === revBefore) {
          deps.targetCache?.set(deviceId, { target, staleAt: cached.staleAt, demotionAt: now });
        }
        return target;
      }
      try {
        const target = await resolveOwnedTarget(deviceId, deps);
        // a device with no target yet (creds or neighbour entry missing) is retried sooner
        const freshFor = target === null ? deps.timing.unresolvedRetryMs : deps.timing.targetRefreshMs;
        if (deps.secretsRev?.get(deviceId) === revBefore) {
          deps.targetCache?.set(deviceId, { target, staleAt: now + freshFor, demotionAt: now });
        }
        // the caches hold credentials until told of a change, so a change whose announcement was missed is told here
        const before = cached?.target;
        if (
          before &&
          target &&
          JSON.stringify({ ...before, sensorsDisabled: false }) !==
            JSON.stringify({ ...target, sensorsDisabled: false })
        ) {
          deps.onTargetChanged?.(deviceId);
        }
        return target;
      } catch (error) {
        // a failed read is not a departure: the last resolved target stays, and the device is read again after
        // the unresolved-retry window rather than every tick, so a hub outage does not fill each tick with lookups
        readFailures.push(`${deviceId}: ${getErrorMessage(error)}`);
        const target = cached?.target ?? null;
        deps.targetCache?.set(deviceId, {
          target,
          staleAt: now + deps.timing.unresolvedRetryMs,
          demotionAt: cached?.demotionAt ?? now,
        });
        return target;
      }
    }),
    TARGET_RESOLVE_CONCURRENCY,
  );
  for (const [index, deviceId] of ownedIds.entries()) {
    const target = targets[index] ?? null;
    if (target === null) continue;
    // a pdu whose model names no vendor takes the profile its probed vendor oid falls under, a tick or two later
    const vendorOid =
      target.kind === KIND_PDU && target.pduProfile === null ? deps.snmpProbe?.vendorOidOf?.(deviceId) : undefined;
    const probedProfile =
      vendorOid === undefined
        ? undefined
        : Object.entries(PDU_PROFILES).find(([, profile]) =>
            `${vendorOid}.`.startsWith(`${profile.sysobjectid_prefix}.`),
          )?.[0];
    if (target.kind === KIND_PDU || target.kind === KIND_SWITCH) {
      snmpTargets.push({
        deviceId,
        ip: target.bmcIp,
        snmp: target.snmp,
        sharedCommunity: target.kind === KIND_PDU && !target.snmpRefused,
        ...(target.kind === KIND_PDU && target.pduProfile === null && probedProfile === undefined
          ? { unidentified: true }
          : {}),
      });
    }
    // Live OOB-outcome tier, floored by the device-health demotion so a known-bad BMC starts throttled.
    // Left unset until either is known, so the hub shows no state rather than a guessed `ok`.
    const tier =
      tracker.has(deviceId) || target.sensorsDisabled
        ? moreSevereTier(
            tracker.tierOf(deviceId, now, deps.timing.halfOpenCooldownMs),
            target.sensorsDisabled ? 'unauthorized' : 'full',
          )
        : undefined;
    owned.push({
      device_id: deviceId,
      kind: target.kind,
      pdu_profile: target.pduProfile ?? probedProfile ?? null,
      bmc_ip: isIpLiteral(target.bmcIp) ? target.bmcIp : null,
      address_families: [...target.icmpFamilies],
      icmp_addresses: target.icmpAddresses,
      monitoring_tier: tier,
      sensors_disabled: tier === 'unauthorized' || tier === 'suspended',
      internal_name: target.internalName,
      ...(target.kind === KIND_PDU || target.kind === KIND_SWITCH
        ? {
            snmp_v3:
              target.snmp?.version === '3'
                ? {
                    user: target.snmp.v3.user,
                    auth_protocol: target.snmp.v3.authProtocol,
                    priv_protocol: target.snmp.v3.privProtocol ?? null,
                  }
                : null,
            snmp_community: target.snmp?.version === '2c' ? target.snmp.community : null,
            ...(target.snmpRefused ? { snmp_refused: true } : {}),
          }
        : {}),
      ...(target.kind === KIND_SWITCH ? { switch_nos: target.switchNos } : {}),
      ...(deps.secretsRev?.has(deviceId) ? { secrets_rev: deps.secretsRev.get(deviceId) } : {}),
    });
  }
  if (readFailures.length > 0) {
    await deps.logger.warning(
      `${readFailures.length} device(s) kept on their last resolved target after a failed read: ${readFailures.slice(0, 5).join('; ')}${readFailures.length > 5 ? ' ...' : ''}`,
      { appClassName: deps.appClassName, jobId: deps.jobId },
    );
  }
  if (deps.timing.snmpProbeMs !== null) deps.snmpProbe?.schedule(snmpTargets, now, deps.timing.snmpProbeMs);
  return owned;
}
