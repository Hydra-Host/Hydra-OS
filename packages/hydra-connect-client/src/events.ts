import { z } from 'zod/v4';
import { TYPE_ID_SUFFIX } from './typeid';
import { usageEventDataSchema, type UsageEventType } from './usage';

// CloudEvents 1.0 carrying the usage lane's hand-picked properties; every `data` field must be in the Hydra Connect docs.

const timestamp = z.iso.datetime({ offset: true });

/** The CloudEvents `source` a hub stamps on its events; the only one Hydra Connect accepts from that instance. */
export const hubEventSource = (instanceId: string) => `hydraos://${instanceId}`;

const envelope = z.strictObject({
  specversion: z.literal('1.0'),
  // BOSS-minted, unique per instance. Hydra dedupes on it.
  id: z.string().min(1).max(128),
  source: z.string().regex(new RegExp(`^hydraos://bi_${TYPE_ID_SUFFIX}$`), 'Expected hydraos://<instanceId>'),
  time: timestamp,
  datacontenttype: z.literal('application/json'),
});

const event = <T extends string, D extends z.ZodType>(type: T, data: D) =>
  envelope.extend({ type: z.literal(type), data });

const usage = <T extends UsageEventType>(type: T) => event(type, usageEventDataSchema(type));

export const KnownHydraConnectEventSchema = z.discriminatedUnion('type', [
  usage('organization.created'),
  usage('organization.suspended'),
  usage('organization.unsuspended'),
  usage('member.added'),
  usage('member.removed'),
  usage('zone.created'),
  usage('zone.deactivated'),
  usage('zone.alert'),
  usage('bridge.alert'),
  usage('zctrl.maintenance.changed'),
  usage('device.failed'),
  usage('device.diagnostics.failed'),
  usage('device.power_changed'),
  usage('lifecycle.dispatched'),
  usage('lifecycle.deferred'),
  usage('cluster.attached'),
  usage('cluster.detached'),
  usage('deployment.fabric_applied'),
  usage('deployment.fabric_failed'),
  usage('provision.started'),
  usage('lifecycle.completed'),
  usage('lifecycle.failed'),
  usage('provision.completed'),
  usage('provision.failed'),
  usage('reprovision.completed'),
  usage('deprovision.completed'),
  usage('deprovision.failed'),
  usage('deployment.interruption.scheduled'),
  usage('deployment.interruption.completed'),
  usage('deployment.interruption.queued'),
]);

export type KnownHydraConnectEvent = z.infer<typeof KnownHydraConnectEventSchema>;
export type HydraConnectEventType = KnownHydraConnectEvent['type'];

export const HYDRA_CONNECT_EVENT_TYPES = KnownHydraConnectEventSchema.options.map(
  (o) => o.shape.type.value,
) as HydraConnectEventType[];

const knownTypes = new Set<string>(HYDRA_CONNECT_EVENT_TYPES);

// Keeps every raw event, so a type this version doesn't know (a newer BOSS)
// is still accepted: strict envelope, untyped data.
export const UnknownHydraConnectEventSchema = envelope.extend({
  type: z
    .string()
    .min(1)
    .max(128)
    .refine((t) => !knownTypes.has(t), 'Known event type with invalid data'),
  data: z.record(z.string(), z.unknown()),
});

export const HydraConnectEventSchema = z.union([KnownHydraConnectEventSchema, UnknownHydraConnectEventSchema]);

export type HydraConnectEvent = z.infer<typeof HydraConnectEventSchema>;

export const MAX_EVENTS_PER_BATCH = 500;

export const IngestEventsBodySchema = z.strictObject({
  events: z.array(HydraConnectEventSchema).min(1).max(MAX_EVENTS_PER_BATCH),
});

export type IngestEventsBody = z.infer<typeof IngestEventsBodySchema>;

export const IngestEventsResponseSchema = z.object({
  // Newly stored; `duplicates` were already stored by an earlier batch.
  accepted: z.int().nonnegative(),
  duplicates: z.int().nonnegative(),
});

export type IngestEventsResponse = z.infer<typeof IngestEventsResponseSchema>;
