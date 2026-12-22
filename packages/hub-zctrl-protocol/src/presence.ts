import { z } from 'zod';

// a python-parity hash: booleans are the strings 'True'/'False' and registered_at is float seconds
export const ZoneControllerPresenceHashSchema = z.object({
  instance_id: z.string().min(1),
  is_leader: z.string().optional(),
  brokkr_worker_version: z.string().optional(),
  brokkr_live_version: z.string().optional(),
  registered_at: z.string().optional(),
  interfaces_json: z.string().optional(),
  active_plugins_json: z.string().optional(),
  // JSON of zctrlCapabilitiesSchema; absent from a zone controller that predates the field
  capabilities_json: z.string().optional(),
  // JSON of the zone controller dhcp standby health projection; absent from one that predates the field
  dhcp_standby_health: z.string().optional(),
  // which results queue the zone controller writes: 'zone' or 'shared'; absent from one that predates the field
  results_queue: z.string().optional(),
});

export type ZoneControllerPresenceHash = z.infer<typeof ZoneControllerPresenceHashSchema>;

export type ZoneControllerPresenceHashInput = z.input<typeof ZoneControllerPresenceHashSchema>;

/** @deprecated Use `ZoneControllerPresenceHashSchema`. */
export const BridgePresenceHashSchema = ZoneControllerPresenceHashSchema;
/** @deprecated Use `ZoneControllerPresenceHash`. */
export type BridgePresenceHash = ZoneControllerPresenceHash;
/** @deprecated Use `ZoneControllerPresenceHashInput`. */
export type BridgePresenceHashInput = ZoneControllerPresenceHashInput;
