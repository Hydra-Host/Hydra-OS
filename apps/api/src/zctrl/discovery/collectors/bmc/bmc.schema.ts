import { z } from 'zod';

export const bmcSchema = z
  .object({
    ipv4: z.string().min(1).nullable(),
    mac: z.string().min(1).nullable(),
    ipv6: z.string().nullable().optional(),
    firmwareRevision: z.string().nullable().optional(),
    manufacturerId: z.number().int().nullable().optional(),
    manufacturerName: z.string().nullable().optional(),
    productId: z.number().int().nullable().optional(),
  })
  .passthrough();

export type BmcInput = z.infer<typeof bmcSchema>;
