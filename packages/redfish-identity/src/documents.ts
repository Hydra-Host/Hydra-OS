import { z } from 'zod';

const lenientString = z.string().nullable().catch(null);
const lenientRecord = z.record(z.string(), z.unknown()).nullable().catch(null);

// iLO 4 serves lowercase links whose members carry href instead of @odata.id
export const redfishLinkSchema = z.object({ '@odata.id': lenientString, href: lenientString });
export const redfishLinkListSchema = z.array(redfishLinkSchema).catch([]);
const systemLinksSchema = z
  .object({ ManagedBy: redfishLinkListSchema, Chassis: redfishLinkListSchema })
  .nullable()
  .catch(null);

export const serviceRootSchema = z.object({
  Vendor: lenientString,
  Product: lenientString,
  UUID: lenientString,
  RedfishVersion: lenientString,
  Oem: lenientRecord,
  Systems: redfishLinkSchema.nullable().catch(null),
  Managers: redfishLinkSchema.nullable().catch(null),
});

export const computerSystemSchema = z.object({
  Manufacturer: lenientString,
  Model: lenientString,
  SubModel: lenientString,
  SKU: lenientString,
  SerialNumber: lenientString,
  UUID: lenientString,
  BiosVersion: lenientString,
  PowerState: lenientString,
  ProcessorSummary: z.object({ Model: lenientString }).nullable().catch(null),
  Bios: redfishLinkSchema.nullable().catch(null),
  Links: systemLinksSchema,
  links: systemLinksSchema,
  Oem: lenientRecord,
});

export const managerSchema = z.object({
  Model: lenientString,
  FirmwareVersion: lenientString,
  ManagerType: lenientString,
  LastResetTime: lenientString,
  Oem: lenientRecord,
});

export type RedfishLink = z.infer<typeof redfishLinkSchema>;
export type ServiceRoot = z.infer<typeof serviceRootSchema>;
export type ComputerSystem = z.infer<typeof computerSystemSchema>;
export type Manager = z.infer<typeof managerSchema>;
