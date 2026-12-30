import { z } from 'zod/v4';

// What the hub plugin picks from each bus event. Hub vocabularies stay open strings so a newer hub's new value
// still ingests; the length cap keeps free text out.
const vocab = z.string().min(1).max(64);
const count = z.number().nonnegative();
const label = z.string().min(1).max(128).nullable();

// Ids were added after hubs shipped without them: optional, so an older hub's event still ingests.
const id = z.string().min(1).max(128).optional();
const nullableId = z.string().min(1).max(128).nullable().optional();

/** The device an event names, as the hub read it when the event fired: state, placement, hardware, features and listed prices. */
export const DEVICE_SUMMARY_PROPERTIES = {
  serverId: label,
  role: label,
  serverRole: label,
  status: z.string().min(1).max(128),
  lifecycleStatus: label,
  powerStatus: label,
  zoneId: label,
  supplierOrganizationId: label,
  vendor: label,
  model: label,
  architecture: label,
  cpuVendor: label,
  cpuModel: label,
  cpuCount: count,
  cpuCores: count.nullable(),
  gpuVendor: label,
  gpuModel: label,
  gpuArchitecture: label,
  gpuCount: count,
  gpuMemoryMb: count.nullable(),
  memoryMb: count.nullable(),
  storageDriveCount: count,
  storageBytes: count,
  teeCapable: label,
  teeEnabled: z.boolean().nullable(),
  vpcCapable: z.boolean().nullable(),
  ecoMode: z.boolean().nullable(),
  isListed: z.boolean().nullable(),
  isInterruptible: z.boolean().nullable(),
  hourlyPrice: count.nullable(),
  floorHourlyPrice: count.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
} satisfies z.ZodRawShape;

export const DeviceSummarySchema = z.object(DEVICE_SUMMARY_PROPERTIES);
export type DeviceSummary = z.infer<typeof DeviceSummarySchema>;

const device = DeviceSummarySchema.nullable().optional();
const onDevice = { deviceId: id, device };
const onDeviceOrNone = { deviceId: nullableId, device };

const jobOutcome = {
  jobType: vocab,
  jobId: id,
  deploymentId: nullableId,
  organizationId: nullableId,
  ...onDeviceOrNone,
};
const timedOutcome = { ...jobOutcome, durationMs: count.nullable() };
const lifecycleRequest = {
  jobId: id,
  jobType: vocab,
  deploymentId: nullableId,
  organizationId: nullableId,
  source: vocab,
  ...onDeviceOrNone,
};
const fabric = { deploymentId: id, deviceId: nullableId, zoneId: id, organizationId: nullableId, planId: id };
const failedDeployment = { deploymentId: nullableId, customerOrganizationId: nullableId };

export const USAGE_EVENT_PROPERTIES = {
  'organization.created': { organizationId: id, tenantType: vocab },
  'organization.suspended': { organizationId: id },
  'organization.unsuspended': { organizationId: id },
  'member.added': { organizationId: id, role: vocab },
  'member.removed': { organizationId: id },
  'zone.created': { zoneId: id, networkType: vocab },
  'zone.deactivated': { zoneId: id },
  'zone.alert': { zoneId: id, timeSinceHeartbeatSeconds: count, deviceCount: count, activeRentalsCount: count },
  'bridge.alert': { zoneId: id, timeSinceLastSeenSeconds: count, bridgeVersion: vocab.nullable(), ...onDevice },
  'zctrl.maintenance.changed': { zoneId: id },
  'device.failed': {
    failureClass: vocab,
    customerImpacting: z.boolean(),
    lifecycleJobId: nullableId,
    ...failedDeployment,
    ...onDevice,
  },
  'device.diagnostics.failed': {
    type: vocab,
    errorCount: count,
    episodeKey: id,
    ...failedDeployment,
    ...onDevice,
  },
  'device.power_changed': { from: vocab.nullable(), to: vocab.nullable(), source: vocab, ...onDevice },
  'lifecycle.dispatched': lifecycleRequest,
  'lifecycle.deferred': { ...lifecycleRequest, cause: vocab, deferredBy: vocab.nullable() },
  'cluster.attached': { deploymentId: id, clusterId: id, organizationId: nullableId },
  'cluster.detached': { deploymentId: id, clusterId: nullableId, organizationId: nullableId },
  'deployment.fabric_applied': fabric,
  'deployment.fabric_failed': { ...fabric, operation: vocab, errorCode: vocab },
  'provision.started': {
    jobId: id,
    deploymentId: id,
    organizationId: nullableId,
    supplierOrganizationId: nullableId,
    internalProvision: z.boolean(),
    manualBilling: z.boolean(),
    billingFrequency: vocab,
    deviceClass: vocab,
    ...onDevice,
  },
  'lifecycle.completed': timedOutcome,
  'lifecycle.failed': { ...timedOutcome, aborted: z.boolean(), reason: vocab },
  'provision.completed': timedOutcome,
  'provision.failed': { ...jobOutcome, reason: vocab, customerNotified: z.boolean().nullable() },
  'reprovision.completed': jobOutcome,
  'deprovision.completed': jobOutcome,
  'deprovision.failed': jobOutcome,
  'deployment.interruption.scheduled': { deploymentId: id, organizationId: nullableId, leadSeconds: count },
  'deployment.interruption.completed': { deploymentId: id, organizationId: nullableId },
  'deployment.interruption.queued': { incomingOrgId: id, delayMs: count, ...onDevice },
} satisfies Record<string, z.ZodRawShape>;

type UsageShapes = typeof USAGE_EVENT_PROPERTIES;

export type UsageEventType = keyof UsageShapes;

// The picked properties, without the open index signature ingest allows.
export type UsageEventData = { [E in UsageEventType]: z.output<z.ZodObject<UsageShapes[E]>> };

export const USAGE_EVENT_TYPES = Object.keys(USAGE_EVENT_PROPERTIES).filter(
  (t): t is UsageEventType => t in USAGE_EVENT_PROPERTIES,
);

// Loose, so a newer hub that picks one more property is not rejected.
export const usageEventDataSchema = <E extends UsageEventType>(type: E) => z.looseObject(USAGE_EVENT_PROPERTIES[type]);
