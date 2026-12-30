import { z } from 'zod';

import { nonEmptyLiteralConfigStringSchema } from './telegraf-substitution';

// mirrors the hub's SnmpV3SecretSchema, which validates on write; this only guards the opened plaintext
export const snmpV3CredentialsSchema = z
  .object({
    user: z.string().min(1),
    authProtocol: z.enum(['MD5', 'SHA', 'SHA224', 'SHA256', 'SHA384', 'SHA512']),
    authPass: z.string().min(1),
    privProtocol: z.enum(['DES', 'AES128', 'AES256']).optional(),
    privPass: z.string().min(1).optional(),
  })
  .strict();
export type SnmpV3Credentials = z.infer<typeof snmpV3CredentialsSchema>;

export const snmpV2cCredentialsSchema = z.object({ community: z.string().min(1) }).strict();

// the zone's default for one SNMP purpose (SNMP_PDU, SNMP_SWITCH): a single sealed atom every device without its
// own secret falls back to, so a rotation is one write instead of one per device
export const zoneSnmpDefaultKey = (purpose: string): string => `config:snmp-default:${purpose}`;

// carried by the telemetry atom of SNMP-polled devices only: which secret the zone controller reads for the device
export const deviceSnmpSourceSchema = z.object({
  snmp_own_secret: z.boolean(),
  snmp_default_purpose: z.string().min(1),
});
export type DeviceSnmpSource = z.infer<typeof deviceSnmpSourceSchema>;

// the device's current SNMP secret; the hub keeps only one kind current at a time
export type DeviceSnmpCredentials =
  | { readonly version: '3'; readonly v3: SnmpV3Credentials }
  | { readonly version: '2c'; readonly community: string };

// what the zone controller pushes to telegraf-manager: everything but the passphrases, which telegraf
// reads through the manager's secret store
export const snmpV3ParamsSchema = z.object({
  user: nonEmptyLiteralConfigStringSchema,
  auth_protocol: snmpV3CredentialsSchema.shape.authProtocol,
  priv_protocol: snmpV3CredentialsSchema.shape.privProtocol.unwrap().nullable(),
});
export type SnmpV3Params = z.infer<typeof snmpV3ParamsSchema>;
