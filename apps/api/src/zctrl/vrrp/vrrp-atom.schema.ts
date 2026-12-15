import { isValidIpv4Cidr } from '@repo/utils';
import { z } from 'zod';

export const VrrpAtomSchema = z
  .object({
    vip: z
      .string()
      .min(1)
      .refine(isValidIpv4Cidr)
      .describe('VRRP floating IP in host/mask CIDR form, e.g. "10.0.1.1/24".'),
    ifaceByBridge: z
      .record(z.string().min(1))
      .describe(
        "Per-zone-controller NIC to bind the VIP on, keyed by the zone controller's Device.name (== BRIDGE_HOSTNAME). " +
          "A zone's zone controllers can name the VIP-facing NIC differently; a zone controller absent from this map does not bind the VIP.",
      ),
    garpCount: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe(
        'Gratuitous ARPs the leader sends on a fresh VIP bind (zone-level tuning; zone controller defaults to 5).',
      ),
  })
  .strict();

export type VrrpAtom = z.infer<typeof VrrpAtomSchema>;
