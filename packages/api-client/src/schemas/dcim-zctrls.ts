import { z } from 'zod';

import { DeviceCoreSchema, DeviceCoreUpdateSchema, DeviceListFiltersSchema } from './device-core';
import { InterfaceSchema } from './interface';
import { PaginationQuerySchema } from './pagination';

export const ZoneControllerTypeEnum = z
  .enum(['managed', 'self-hosted'])
  .describe('Deployment model of the zone controller');
export type ZoneControllerType = z.infer<typeof ZoneControllerTypeEnum>;

export const ZoneControllerResponseSchema = z.object({
  id: z.string().describe('Hydra OS Device UUID of the zone controller'),
  name: z.string().describe('Display name of the zone controller'),
  nickname: z.string().nullable().describe('Operator-supplied display nickname'),
  status: z.string().describe('Current operational status of the zone controller'),
  type: ZoneControllerTypeEnum.describe('Deployment model of the zone controller'),
  datacenter: z
    .object({
      id: z.string().describe('Hydra OS Zone UUID of the zone'),
      name: z.string().describe('Name of the datacenter'),
    })
    .describe('Datacenter the zone controller is located in'),
  interfaces: z.array(InterfaceSchema).describe('Network interfaces attached to the zone controller'),
  ...DeviceCoreSchema.omit({ status: true }).shape,
  online: z
    .boolean()
    .describe('Whether the zone controller is reporting live right now (recent Redis heartbeat); derived at read time'),
  is_leader: z.boolean().describe('Whether this zone controller currently holds zone leadership'),
  created_at: z.string().describe('When the zone controller device record was created (ISO-8601)'),
  updated_at: z.string().describe('When the zone controller device record was last updated (ISO-8601)'),
  active_plugins: z
    .array(
      z.object({
        id: z.string().describe('Stable plugin identifier from the plugin manifest'),
        version: z.string().describe('Version of the plugin active on the zone controller'),
      }),
    )
    .describe(
      'Plugins active on this zone controller, self-reported via the live presence heartbeat; empty when offline',
    ),
});

export type ZoneControllerResponse = z.infer<typeof ZoneControllerResponseSchema>;

export const ZoneControllersQuerySchema = PaginationQuerySchema.merge(DeviceListFiltersSchema);
export type ZoneControllersQuery = z.infer<typeof ZoneControllersQuerySchema>;

// A zone controller's name and zone are fixed: its presence and VRRP bindings key on its hostname, its queue on the zone UUID.
export const UpdateZoneControllerRequestSchema = DeviceCoreUpdateSchema.omit({ name: true, zoneId: true });
export type UpdateZoneControllerRequest = z.infer<typeof UpdateZoneControllerRequestSchema>;

export const ZoneControllerEgressKindEnum = z
  .enum(['nat-prefix', 'wan', 'public-interface'])
  .describe(
    'Source of the network: a NAT prefix of a zone with a zone controller, the WAN address that a zone controller reports, or a public address on a zone controller interface',
  );
export type ZoneControllerEgressKind = z.infer<typeof ZoneControllerEgressKindEnum>;

export const ZoneControllerEgressNetworkSchema = z.object({
  cidr: z.string().describe('Public IPv4 network in CIDR form, unique in the list; a single address is a /32'),
  kind: ZoneControllerEgressKindEnum,
  zone: z
    .object({
      uuidSuffix: z.string().describe('5-character suffix of the zone UUID'),
      name: z.string().describe('Zone display name'),
    })
    .describe('Zone that the network belongs to'),
  devices: z
    .array(z.string())
    .describe('Names of the zone controllers that egress from this network, sorted; empty for a NAT prefix'),
});
export type ZoneControllerEgressNetwork = z.infer<typeof ZoneControllerEgressNetworkSchema>;

export const ZoneControllerEgressResponseSchema = z.object({
  networks: z
    .array(ZoneControllerEgressNetworkSchema)
    .describe('Public egress networks of the zone controllers of every organization, sorted by CIDR'),
});
export type ZoneControllerEgressResponse = z.infer<typeof ZoneControllerEgressResponseSchema>;

/** @deprecated Use `ZoneControllerTypeEnum`. */
export const BridgeTypeEnum = ZoneControllerTypeEnum;
/** @deprecated Use `ZoneControllerType`. */
export type BridgeType = ZoneControllerType;
/** @deprecated Use `ZoneControllerResponseSchema`. */
export const BridgeResponseSchema = ZoneControllerResponseSchema;
/** @deprecated Use `ZoneControllerResponse`. */
export type BridgeResponse = ZoneControllerResponse;
/** @deprecated Use `ZoneControllersQuerySchema`. */
export const BridgesQuerySchema = ZoneControllersQuerySchema;
/** @deprecated Use `ZoneControllersQuery`. */
export type BridgesQuery = ZoneControllersQuery;
