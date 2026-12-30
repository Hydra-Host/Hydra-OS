import { Injectable } from '@nestjs/common';
import type {
  ZoneControllerEgressKind,
  ZoneControllerEgressNetwork,
  ZoneControllerEgressResponse,
} from '@repo/api-client';
import { isPublicIpv4Cidr, parseCidr } from '@repo/utils';
import { uuidSuffix } from '@repo/zctrl-agent-protocol';
import { ContextService } from 'src/common/context/context.service';
import { isNatPrefixSql } from 'src/ipam/prefix/nat-prefix.sql';
import { PrismaClient } from 'src/prisma/prisma.client';

export interface ZctrlEgressRow {
  cidr: string;
  kind: ZoneControllerEgressKind;
  zoneId: string;
  zoneName: string;
  zoneUuidSuffix: string | null;
  deviceName: string | null;
}

const KIND_RANK: Record<ZoneControllerEgressKind, number> = { 'nat-prefix': 0, wan: 1, 'public-interface': 2 };

function compareRows(a: ZctrlEgressRow, b: ZctrlEgressRow): number {
  return (
    KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
    (a.zoneUuidSuffix ?? '').localeCompare(b.zoneUuidSuffix ?? '') ||
    a.zoneName.localeCompare(b.zoneName) ||
    a.zoneId.localeCompare(b.zoneId)
  );
}

function compareCidrs(a: string, b: string): number {
  const left = parseCidr(a);
  const right = parseCidr(b);
  if (left === null || right === null) return a.localeCompare(b);
  return left.base - right.base || left.prefix - right.prefix;
}

/** Keeps the public IPv4 rows, merges rows of one CIDR (best kind wins, devices unite) and sorts by CIDR. */
export function mergeEgressRows(rows: readonly ZctrlEgressRow[]): ZoneControllerEgressNetwork[] {
  const byCidr = new Map<string, { network: Omit<ZoneControllerEgressNetwork, 'devices'>; devices: Set<string> }>();
  for (const row of [...rows].sort(compareRows)) {
    if (!isPublicIpv4Cidr(row.cidr)) continue;
    let entry = byCidr.get(row.cidr);
    if (!entry) {
      entry = {
        network: {
          cidr: row.cidr,
          kind: row.kind,
          zone: { uuidSuffix: row.zoneUuidSuffix ?? uuidSuffix(row.zoneId), name: row.zoneName },
        },
        devices: new Set(),
      };
      byCidr.set(row.cidr, entry);
    }
    if (row.deviceName) entry.devices.add(row.deviceName);
  }
  return [...byCidr.values()]
    .map(({ network, devices }) => ({
      ...network,
      devices: network.kind === 'nat-prefix' ? [] : [...devices].sort(),
    }))
    .sort((a, b) => compareCidrs(a.cidr, b.cidr));
}

@Injectable()
export class ZctrlEgressService {
  constructor(
    private readonly contextService: ContextService,
    private readonly prisma: PrismaClient,
  ) {}

  /** The public egress networks of the zone controllers of approved zones of every organization; operator-scope callers only. */
  async getEgressNetworks(): Promise<ZoneControllerEgressResponse> {
    this.contextService.requirePermission('zctrl-egress', 'read');
    return { networks: mergeEgressRows(await this.loadRows()) };
  }

  private loadRows(): Promise<ZctrlEgressRow[]> {
    return this.prisma.$queryRaw<ZctrlEgressRow[]>`
      WITH zctrl AS (
        SELECT d.id, d.name, z.id AS "zoneId", z.name AS "zoneName", z."uuidSuffix" AS "zoneUuidSuffix"
        FROM "Device" d
        JOIN "Zone" z ON z.id = d."zoneId" AND z."deletedAt" IS NULL AND z."approvalState" = 'APPROVED'
        WHERE d.role = 'Bridge' AND d."deletedAt" IS NULL
      ),
      inside AS (
        SELECT zc.*, ip.id AS "ipId", ip.address
        FROM zctrl zc
        JOIN "Interface" i ON i."deviceId" = zc.id AND i."deletedAt" IS NULL
        JOIN "IpAddress" ip ON ip."interfaceId" = i.id AND ip."deletedAt" IS NULL AND ip.status <> 'DEPRECATED'
      )
      SELECT host(o.address) || '/32' AS cidr, 'wan' AS kind,
             ins."zoneId", ins."zoneName", ins."zoneUuidSuffix", ins.name AS "deviceName"
      FROM inside ins
      JOIN "IpAddress" o ON o."natInsideId" = ins."ipId" AND o."deletedAt" IS NULL AND o.status <> 'DEPRECATED'
      WHERE family(o.address) = 4
      UNION ALL
      SELECT host(ins.address) || '/32', 'public-interface',
             ins."zoneId", ins."zoneName", ins."zoneUuidSuffix", ins.name
      FROM inside ins
      WHERE family(ins.address) = 4
      UNION ALL
      SELECT p.prefix::text, 'nat-prefix', z.id, z.name, z."uuidSuffix", NULL
      FROM "Prefix" p
      JOIN "Zone" z ON z.id = p."zoneId" AND z."deletedAt" IS NULL AND z."approvalState" = 'APPROVED'
      LEFT JOIN "IpamPrefixVlanRole" pr ON pr.id = p."prefixRoleId"
      WHERE p."deletedAt" IS NULL
        AND p.status = 'ACTIVE'
        AND family(p.prefix) = 4
        AND ${isNatPrefixSql('p', 'pr')}
        AND EXISTS (SELECT 1 FROM zctrl zc WHERE zc."zoneId" = p."zoneId")
    `;
  }
}
