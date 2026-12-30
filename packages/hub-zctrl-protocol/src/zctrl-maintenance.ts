import { z } from 'zod';

// one fixed key per zone, under the zone prefix; absent means no zone controller is in maintenance
export const ZCTRL_MAINTENANCE_KEY = 'bridge:config:maintenance';

export const ZctrlMaintenanceAtomSchema = z
  .object({
    instanceIds: z
      .array(z.string().min(1))
      .describe('Zone controllers in maintenance, by Device.name (== BRIDGE_HOSTNAME), sorted.'),
  })
  .strict();

export type ZctrlMaintenanceAtom = z.infer<typeof ZctrlMaintenanceAtomSchema>;
