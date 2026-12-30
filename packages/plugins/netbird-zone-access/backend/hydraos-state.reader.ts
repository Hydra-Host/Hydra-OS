import { PLUGIN_PRISMA_CLIENT, type PluginDb } from '@hydrahost/plugin-sdk';
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';

import { NetbirdZoneListResponseSchema, type NetbirdZoneSummary } from '../schemas';

const ZoneRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  uuidSuffix: z.string().nullable(),
  networkType: z.enum(['FLAT', 'VPC']),
  deletedAt: z.coerce.date().nullable(),
  approvalState: z.enum(['PENDING', 'APPROVED']),
});

export type ZoneRow = z.infer<typeof ZoneRowSchema>;

const ZONE_COLUMNS = 'id, name, "uuidSuffix", "networkType", "deletedAt", "approvalState"';

const ACTIVE_ZONE_SQL = `"deletedAt" IS NULL AND "approvalState" = 'APPROVED'`;

const MANAGED_ZONES_SQL = `
  SELECT z.id, z.name, o.name AS "organizationName", z."deletedAt"
  FROM "Zone" z
  LEFT JOIN "Organization" o ON o.id = z."organizationId"
  WHERE z."deletedAt" IS NULL
    OR EXISTS (
      SELECT 1 FROM plugin_netbird_zone_access.external_id_ledger l WHERE l.zone_id::text = z.id
    )
    OR EXISTS (
      SELECT 1 FROM plugin_netbird_zone_access.bridge_setup_keys k WHERE k.zone_id::text = z.id
    )
  ORDER BY z."deletedAt" IS NOT NULL, lower(z.name), z.id
`;

const ZoneBridgeRowSchema = z.object({ id: z.string().uuid(), name: z.string(), inMaintenance: z.boolean() });

export type ZoneBridge = z.infer<typeof ZoneBridgeRowSchema>;

// an open maintenance window takes a zone controller out of routing
const IN_MAINTENANCE_SQL = `EXISTS (
    SELECT 1 FROM "DeviceMaintenance" m WHERE m."deviceId" = d.id AND m."disabledAt" IS NULL
  )`;

const ZONE_ZCTRL_SQL = `
  SELECT d.id, d.name, ${IN_MAINTENANCE_SQL} AS "inMaintenance"
  FROM "Device" d
  WHERE d.id = $1 AND d."zoneId" = $2 AND d.role::text = 'Bridge' AND d."deletedAt" IS NULL
  LIMIT 1
`;

const ZonePrefixRowSchema = z.object({ cidr: z.string(), label: z.string() });

export type ZonePrefix = z.infer<typeof ZonePrefixRowSchema>;

const BridgeIdentityRowSchema = z.object({
  instanceId: z.string(),
  netbirdIp: z.string().nullable(),
  inMaintenance: z.boolean(),
});

export type BridgeIdentity = z.infer<typeof BridgeIdentityRowSchema>;

const NETBIRD_INTERFACE = 'wt0';

const ZCTRL_IDENTITIES_SQL = `
  SELECT DISTINCT ON (h."instanceId")
    h."instanceId" AS "instanceId",
    overlay.address AS "netbirdIp",
    EXISTS (
      SELECT 1
      FROM "Device" d
      WHERE d."zoneId" = h."zoneId" AND d.name = h."instanceId" AND d.role = 'Bridge' AND d."deletedAt" IS NULL
        AND ${IN_MAINTENANCE_SQL}
    ) AS "inMaintenance"
  FROM "BridgeHeartbeat" h
  LEFT JOIN LATERAL (
    SELECT host(ip.address) AS address
    FROM "Device" d
    JOIN "Interface" i ON i."deviceId" = d.id AND i.name = $2 AND i."deletedAt" IS NULL
    JOIN "IpAddress" ip ON ip."interfaceId" = i.id AND ip."deletedAt" IS NULL AND family(ip.address) = 4
    WHERE d."zoneId" = h."zoneId" AND d.name = h."instanceId" AND d.role = 'Bridge' AND d."deletedAt" IS NULL
    ORDER BY ip.address
    LIMIT 1
  ) overlay ON true
  WHERE h."zoneId" = $1
    AND h."lastSeenAt" > (now() AT TIME ZONE 'UTC') - interval '24 hours'
  ORDER BY h."instanceId", h."lastSeenAt" DESC
`;

const MANAGEMENT_PREFIXES_SQL = `
  WITH occupant AS (
    SELECT p.id AS prefix_id, d.role::text AS device_role, i."mgmtOnly" AS mgmt_only
    FROM "Prefix" p
    JOIN "IpAddress" ia ON ia.address <<= p.prefix AND ia."deletedAt" IS NULL
    JOIN "Interface" i ON ia."interfaceId" = i.id AND i."deletedAt" IS NULL
    JOIN "Device" d ON i."deviceId" = d.id AND d."zoneId" = p."zoneId" AND d."deletedAt" IS NULL
    WHERE p."zoneId" = $1 AND p."deletedAt" IS NULL
  )
  SELECT DISTINCT p.prefix::text AS cidr,
    CASE
      WHEN pr.slug = 'allocation' THEN 'In-Band Management'
      WHEN EXISTS (SELECT 1 FROM occupant o WHERE o.prefix_id = p.id AND o.device_role IN ('PDU', 'CDU'))
        THEN 'Meters (PDUs, CDUs)'
      WHEN EXISTS (SELECT 1 FROM occupant o WHERE o.prefix_id = p.id AND o.device_role IN ('Switch', 'Router', 'NetworkSwitch'))
        THEN 'OOB Management'
      WHEN EXISTS (SELECT 1 FROM occupant o WHERE o.prefix_id = p.id AND o.device_role = 'Server')
        THEN 'BMC Management'
      ELSE 'Management'
    END AS label
  FROM "Prefix" p
  LEFT JOIN "IpamPrefixVlanRole" pr ON p."prefixRoleId" = pr.id
  WHERE p."zoneId" = $1
    AND p."deletedAt" IS NULL
    AND p.status = 'ACTIVE'::"PrefixStatus"
    AND family(p.prefix) = 4
    AND masklen(p.prefix) <= 24
    AND NOT EXISTS (
      SELECT 1 FROM "TagAssignment" ta
      JOIN "Tag" t ON t.id = ta."tagId"
      WHERE ta."objectId" = p.id AND t.slug = 'customer-primary'
    )
    AND (
      p.role = 'MANAGEMENT'::"IpamRole"
      OR pr.slug = 'management'
      OR EXISTS (SELECT 1 FROM occupant o WHERE o.prefix_id = p.id AND o.mgmt_only)
      OR (
        pr.slug = 'allocation'
        AND EXISTS (
          SELECT 1 FROM "Prefix" ch
          WHERE ch."zoneId" = p."zoneId"
            AND ch."deletedAt" IS NULL
            AND masklen(ch.prefix) = 30
            AND ch.prefix << p.prefix
        )
      )
    )
  ORDER BY 1, 2
`;

const VPC_SUBNETS_SQL = `
  SELECT p.prefix::text AS cidr, 'Common' AS label
  FROM "Prefix" p
  LEFT JOIN "IpamPrefixVlanRole" pr ON p."prefixRoleId" = pr.id
  WHERE p."zoneId" = $1
    AND p."deletedAt" IS NULL
    AND p.status = 'ACTIVE'::"PrefixStatus"
    AND pr.slug = 'common'
    AND family(p.prefix) = 4
  ORDER BY p.prefix
`;

@Injectable()
export class HydraOsStateReader {
  constructor(@Inject(PLUGIN_PRISMA_CLIENT) private readonly db: PluginDb) {}

  async listManagedZones(): Promise<NetbirdZoneSummary[]> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(MANAGED_ZONES_SQL);
    return NetbirdZoneListResponseSchema.parse(rows);
  }

  async getActiveZones(): Promise<ZoneRow[]> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(
      `SELECT ${ZONE_COLUMNS} FROM "Zone" WHERE ${ACTIVE_ZONE_SQL}`,
    );
    return z.array(ZoneRowSchema).parse(rows);
  }

  async getZoneById(zoneId: string): Promise<ZoneRow | null> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(
      `SELECT ${ZONE_COLUMNS} FROM "Zone" WHERE id = $1 AND ${ACTIVE_ZONE_SQL} LIMIT 1`,
      zoneId,
    );
    const zones = z.array(ZoneRowSchema).parse(rows);
    return zones[0] ?? null;
  }

  async getZoneZctrl(zoneId: string, bridgeId: string): Promise<ZoneBridge | null> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(ZONE_ZCTRL_SQL, bridgeId, zoneId);
    return z.array(ZoneBridgeRowSchema).parse(rows)[0] ?? null;
  }

  async getZoneByIdWithDeleted(zoneId: string): Promise<ZoneRow | null> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(
      `SELECT ${ZONE_COLUMNS} FROM "Zone" WHERE id = $1 LIMIT 1`,
      zoneId,
    );
    return z.array(ZoneRowSchema).parse(rows)[0] ?? null;
  }

  async getZonesByIdWithDeleted(zoneIds: string[]): Promise<ZoneRow[]> {
    if (zoneIds.length === 0) return [];
    const rows = await this.db.$queryRawUnsafe<unknown[]>(
      `SELECT ${ZONE_COLUMNS} FROM "Zone" WHERE id = ANY($1::text[]) ORDER BY "deletedAt" NULLS FIRST, id`,
      zoneIds,
    );
    return z.array(ZoneRowSchema).parse(rows);
  }

  async getZoneManagementPrefixes(zoneId: string): Promise<ZonePrefix[]> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(MANAGEMENT_PREFIXES_SQL, zoneId);
    return z.array(ZonePrefixRowSchema).parse(rows);
  }

  async getZoneVpcSubnets(zoneId: string): Promise<ZonePrefix[]> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(VPC_SUBNETS_SQL, zoneId);
    return z.array(ZonePrefixRowSchema).parse(rows);
  }

  async getZoneZctrlIdentities(zoneId: string): Promise<BridgeIdentity[]> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(ZCTRL_IDENTITIES_SQL, zoneId, NETBIRD_INTERFACE);
    return z.array(BridgeIdentityRowSchema).parse(rows);
  }
}
