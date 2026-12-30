import type { HydraOsEventMap, HydraOsEventName } from '@hydrahost/plugin-sdk';
import type { DeviceSummary, UsageEventData } from '@repo/hydra-connect-client';

import './hydraos-events.types';

export type UsageProperty = string | number | boolean | null | DeviceSummary;
export type UsageProperties = Record<string, UsageProperty>;

// Emitted on the zone controller's own bus, never the hub's.
type SpokeEvent =
  | 'bridge.leadership.changed'
  | 'bridge.saga.step.completed'
  | 'bridge.saga.completed'
  | 'bridge.saga.failed';
export type UsageEvent = Exclude<HydraOsEventName, SpokeEvent>;

// Typed by @repo/hydra-connect-client, the server's ingest schema, so a picker and the server cannot drift.
type Picker<E extends UsageEvent> = (payload: HydraOsEventMap[E], now: Date) => UsageEventData[E] & UsageProperties;

function outcome(p: HydraOsEventMap['reprovision.completed']) {
  return {
    jobId: p.jobId,
    jobType: p.jobType,
    deviceId: p.deviceId,
    deploymentId: p.deploymentId,
    organizationId: p.organizationId,
  };
}

function fabric(p: Omit<HydraOsEventMap['deployment.fabric_applied'], 'pkey'>) {
  return {
    deploymentId: p.deploymentId,
    deviceId: p.deviceId,
    zoneId: p.zoneId,
    organizationId: p.organizationId,
    planId: p.planId,
  };
}

// Picked by hand: never a name, email, address, user id, network key, contract price or error text.
// Typed over every hub event name, so a new core event is a compile error until it is decided here.
export const USAGE_EVENTS: { [E in UsageEvent]: Picker<E> } = {
  'organization.created': (p) => ({ organizationId: p.id, tenantType: p.tenantType }),
  'organization.suspended': (p) => ({ organizationId: p.id }),
  'organization.unsuspended': (p) => ({ organizationId: p.id }),
  'member.added': (p) => ({ organizationId: p.organizationId, role: p.role }),
  'member.removed': (p) => ({ organizationId: p.organizationId }),
  'zone.created': (p) => ({ zoneId: p.id, networkType: p.networkType }),
  'zone.deactivated': (p) => ({ zoneId: p.id }),
  'zone.alert': (p) => ({
    zoneId: p.zoneId,
    timeSinceHeartbeatSeconds: p.timeSinceHeartbeatSeconds,
    deviceCount: p.deviceCount,
    activeRentalsCount: p.activeRentalsCount,
  }),
  'bridge.alert': (p) => ({
    deviceId: p.deviceId,
    zoneId: p.zoneId,
    timeSinceLastSeenSeconds: p.timeSinceLastSeenSeconds,
    bridgeVersion: p.bridgeVersion,
  }),
  'zctrl.maintenance.changed': (p) => ({ zoneId: p.zoneId }),
  'device.failed': (p) => ({
    deviceId: p.deviceId,
    lifecycleJobId: p.lifecycleJobId,
    deploymentId: p.deployment?.id ?? null,
    customerOrganizationId: p.deployment?.customerOrganizationId ?? null,
    failureClass: p.failureClass,
    customerImpacting: p.deployment !== null,
  }),
  'device.diagnostics.failed': (p) => ({
    deviceId: p.deviceId,
    episodeKey: p.episodeKey,
    deploymentId: p.deployment.id,
    customerOrganizationId: p.deployment.customerOrganizationId,
    type: p.type,
    errorCount: p.errors.length,
  }),
  'device.power_changed': (p) => ({
    deviceId: p.deviceId,
    from: p.from,
    to: p.to,
    source: p.source,
  }),
  'lifecycle.dispatched': (p) => ({ ...outcome(p), source: p.source }),
  'lifecycle.deferred': (p) => ({
    ...outcome(p),
    source: p.source,
    cause: p.cause,
    deferredBy: p.deferredBy,
  }),
  'cluster.attached': (p) => ({
    deploymentId: p.deploymentId,
    clusterId: p.clusterId,
    organizationId: p.organizationId,
  }),
  'cluster.detached': (p) => ({
    deploymentId: p.deploymentId,
    clusterId: p.clusterId,
    organizationId: p.organizationId,
  }),
  'deployment.fabric_applied': (p) => fabric(p),
  'deployment.fabric_failed': (p) => ({ ...fabric(p), operation: p.operation, errorCode: p.errorCode }),
  'provision.started': (p) => ({
    jobId: p.jobId,
    deviceId: p.deviceId,
    deploymentId: p.deploymentId,
    organizationId: p.organizationId,
    supplierOrganizationId: p.supplierOrganizationId,
    internalProvision: p.internalProvision,
    manualBilling: p.manualBilling,
    billingFrequency: p.billingFrequency,
    deviceClass: p.deviceClass,
  }),
  'lifecycle.completed': (p) => ({ ...outcome(p), durationMs: p.durationMs }),
  'lifecycle.failed': (p) => ({ ...outcome(p), aborted: p.aborted, reason: p.reason, durationMs: p.durationMs }),
  'provision.completed': (p) => ({ ...outcome(p), durationMs: p.durationMs }),
  'provision.failed': (p) => ({ ...outcome(p), reason: p.reason, customerNotified: p.customerNotified ?? null }),
  'reprovision.completed': (p) => outcome(p),
  'deprovision.completed': (p) => outcome(p),
  'deprovision.failed': (p) => outcome(p),
  'deployment.interruption.scheduled': (p, now) => ({
    deploymentId: p.deploymentId,
    organizationId: p.organizationId,
    leadSeconds: Math.max(0, Math.round((new Date(p.interruptAt).getTime() - now.getTime()) / 1000)),
  }),
  'deployment.interruption.completed': (p) => ({ deploymentId: p.deploymentId, organizationId: p.organizationId }),
  'deployment.interruption.queued': (p) => ({
    incomingOrgId: p.incomingOrgId,
    deviceId: p.deviceId,
    delayMs: p.delayMs,
  }),
};

export const USAGE_EVENT_NAMES = Object.keys(USAGE_EVENTS).filter((name): name is UsageEvent => name in USAGE_EVENTS);

export function usageProperties<E extends UsageEvent>(
  event: E,
  payload: HydraOsEventMap[E],
  now: Date,
): UsageProperties {
  const pick: Picker<E> = USAGE_EVENTS[event];
  return pick(payload, now);
}
