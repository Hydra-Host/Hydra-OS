import { isIP } from 'node:net';

import { z } from 'zod';

import { SWITCH_NOS } from './infra-targets';
import { MONITORING_TIERS } from './monitoring-tier';
import { snmpV3ParamsSchema } from './snmp-credentials';
import { literalConfigStringSchema, nonEmptyLiteralConfigStringSchema } from './telegraf-substitution';

// The ICMP families a device can have an address for; the renderer and the descriptor share this one list.
export const ICMP_ADDRESS_FAMILIES = ['ipmi', 'private', 'public'] as const;
export type IcmpAddressFamily = (typeof ICMP_ADDRESS_FAMILIES)[number];

// Plain address text only: net.isIP accepts an IPv6 zone index, which a device address never carries.
export function isIpLiteral(value: string): boolean {
  return !value.includes('%') && isIP(value) !== 0;
}

const ipLiteralSchema = z.string().refine(isIpLiteral, { message: 'must be an IPv4 or IPv6 address literal' });
const icmpFamilySchema = z.enum(ICMP_ADDRESS_FAMILIES);

export const TARGET_DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const PDU_PROFILE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

// The descriptor the zone controller pushes to telegraf-manager for each device it owns. Both apps derive their
// device type from this schema, so a field added on one side cannot be dropped silently on the other.
export const targetDeviceSchema = z.object({
  device_id: z.string().regex(TARGET_DEVICE_ID_PATTERN),
  kind: z.string().optional(),
  pdu_profile: z.string().regex(PDU_PROFILE_PATTERN).nullish(),
  bmc_ip: ipLiteralSchema.nullish(),
  // ICMP families the device has an address for; absent renders all
  address_families: z.array(icmpFamilySchema).optional(),
  // family -> IP the zone controller resolved, so telegraf pings the device directly
  icmp_addresses: z.record(icmpFamilySchema, ipLiteralSchema).optional(),
  // throttle tier from the zone controller's live OOB outcomes
  monitoring_tier: z.enum(MONITORING_TIERS).optional(),
  // pdu or switch usm parameters; the passphrases travel through the manager's secret store instead
  snmp_v3: snmpV3ParamsSchema.nullish(),
  // per-device v2c community, rendered inline since telegraf takes no secret reference for it
  snmp_community: nonEmptyLiteralConfigStringSchema.nullish(),
  // set when the device's own snmp identity was refused, so a pdu is not polled with the shared community
  snmp_refused: z.boolean().optional(),
  // switch os profile; null for a switch whose os has no snmp profile
  switch_nos: z.enum(SWITCH_NOS).nullish(),
  // the hub's Device.internalName, the series' hostname; a device without one is not rendered
  internal_name: literalConfigStringSchema.nullish(),
  // bumped when the zone controller hears of a change to the device, so the manager drops the secrets it cached
  // even when nothing else here moved (a v3 passphrase rotation changes no other field)
  secrets_rev: z.number().int().nonnegative().optional(),
});
export type TargetDevice = z.infer<typeof targetDeviceSchema>;

// PUT /api/targets carries the full owned set plus the zone's telegraf settings when readable. Devices and zone_config
// stay unparsed so a receiver validates each on its own, dropping an invalid one and keeping the rest.
export const targetsSnapshotEnvelopeSchema = z.object({
  devices: z.array(z.unknown()),
  zone_config: z.unknown().optional(),
});
