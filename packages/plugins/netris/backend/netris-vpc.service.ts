import { randomUUID } from 'node:crypto';

import { getPluginConfigToken, PLUGIN_PRISMA_CLIENT } from '@hydrahost/plugin-sdk';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@repo/database';
import { z } from 'zod';

import type { NetrisConfig } from '../schemas';
import { NetrisClient } from './netris-client';
import { resolveByStoredNetrisId, storedNetrisId, type NetrisIdMapping } from './netris-id-mapping';
import { driverAdapterUniqueViolationMessage } from './unique-violation';

const NETRIS_CONFIG = getPluginConfigToken('netris');

export const NetrisVpcRowSchema = z.object({
  netrisTenantId: z.number(),
  netrisVpcId: z.number(),
  netrisVnetId: z.number(),
  vrfId: z.string().nullable(),
  allocationPrefixId: z.string().nullable(),
  subnetPrefixId: z.string().nullable(),
  gatewayId: z.string().nullable(),
  gatewayIpId: z.string().nullable(),
});
export type NetrisVpcRow = z.infer<typeof NetrisVpcRowSchema>;

export const ZONE_SITE_MAPPING: NetrisIdMapping = {
  table: 'plugin_netris.zone_site',
  keyColumns: ['zone_id'],
  idColumn: 'netris_site_id',
};

const OrgVpcRowSchema = NetrisVpcRowSchema.extend({ sourceClusterId: z.string() });
type OrgVpcRow = z.infer<typeof OrgVpcRowSchema>;

const VPC_ROW_COLUMNS =
  'netris_tenant_id AS "netrisTenantId", netris_vpc_id AS "netrisVpcId", netris_vnet_id AS "netrisVnetId", ' +
  'vrf_id AS "vrfId", allocation_prefix_id AS "allocationPrefixId", subnet_prefix_id AS "subnetPrefixId", ' +
  'gateway_id AS "gatewayId", gateway_ip_id AS "gatewayIpId"';

// Every writer of a plugin_netris.vpc row names its columns from here, so a reused row cannot drift from a created one.
const VPC_COPIED_COLUMNS = [
  'netris_tenant_id',
  'netris_vpc_id',
  'netris_vnet_id',
  'vrf_id',
  'allocation_prefix_id',
  'subnet_prefix_id',
  'gateway_id',
  'gateway_ip_id',
].join(', ');
const VPC_INSERT_COLUMNS = `(cluster_id, organization_id, ${VPC_COPIED_COLUMNS})`;

/** Budget of every transaction that takes the zone site lock: the longest holder makes Netris calls under it. */
export const ZONE_SITE_TX_OPTIONS = { timeout: 60_000 };

/** Advisory-lock key held by a write of a zone's site mapping and by the insert of a VPC row in that zone. */
export function netrisZoneSiteLockKey(zoneId: string): string {
  return `netris-zone-site:${zoneId}`;
}

/** Advisory-lock key every writer of one Netris VPC's subnet/VNet site list must hold. */
export const netrisVpcSitesLockKey = (netrisVpcId: number) => `netris-vpc-sites:${netrisVpcId}`;

interface RollbackContext {
  netrisAclId?: number;
  netrisVnetId?: number;
  netrisSubnetId?: number;
  netrisAllocationId?: number;
  gatewayId?: string;
  subnetPrefixId?: string;
  allocationPrefixId?: string;
  gatewayIpId?: string;
  vrfId?: string;
  netrisVpcId?: number;
  netrisTenantId?: number;
}

interface VpcAddressPlan {
  allocationCidr: string;
  subnetCidr: string;
  gatewayIp: string;
  gatewayCidr: string;
}

@Injectable()
export class NetrisVpcService {
  private readonly logger = new Logger(NetrisVpcService.name);

  constructor(
    @Inject(PLUGIN_PRISMA_CLIENT) private readonly db: PrismaClient,
    @Inject(NETRIS_CONFIG) private readonly config: NetrisConfig,
    private readonly netris: NetrisClient,
  ) {}

  async ensureVpc(clusterId: string, organizationId: string, zoneId: string): Promise<NetrisVpcRow> {
    const existing = await this.load(clusterId);
    if (existing) return existing;
    let created: NetrisVpcRow;
    try {
      const source = await this.loadForOrg(organizationId);
      if (source) {
        const reused = await this.reuseOrgVpc(clusterId, organizationId, zoneId, source);
        this.logger.log(`Reusing Netris VPC ${source.netrisVpcId} of org ${organizationId} for cluster ${clusterId}`);
        return reused;
      }
      created = await this.create(clusterId, organizationId, zoneId);
    } catch (error) {
      if (!isVpcClusterConflict(error)) throw error;
      this.logger.warn(`Detected concurrent VPC create for cluster ${clusterId}; reloading existing VPC row`);
      const raced = await this.load(clusterId);
      if (raced) return raced;
      throw error;
    }
    await this.warnIfOrgHasSeveralTenants(organizationId);
    return created;
  }

  private async load(clusterId: string): Promise<NetrisVpcRow | null> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(
      `SELECT ${VPC_ROW_COLUMNS} FROM plugin_netris.vpc WHERE cluster_id = $1`,
      clusterId,
    );
    const parsed = z.array(NetrisVpcRowSchema).parse(rows);
    return parsed[0] ?? null;
  }

  private async loadForOrg(organizationId: string): Promise<OrgVpcRow | null> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(
      `SELECT ${VPC_ROW_COLUMNS}, cluster_id AS "sourceClusterId" FROM plugin_netris.vpc ` +
        'WHERE organization_id = $1 ORDER BY created_at, id LIMIT 1',
      organizationId,
    );
    const parsed = z.array(OrgVpcRowSchema).parse(rows);
    return parsed[0] ?? null;
  }

  // The site is added before the row exists, so an existing row always has its zone's site.
  private async reuseOrgVpc(
    clusterId: string,
    organizationId: string,
    zoneId: string,
    source: OrgVpcRow,
  ): Promise<NetrisVpcRow> {
    await this.db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        netrisVpcSitesLockKey(source.netrisVpcId),
      );
      // Held before the site is resolved, so a mapping write waits and then sees this zone's VPC row.
      await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', netrisZoneSiteLockKey(zoneId));
      await this.ensureZoneSite(source, zoneId);
      await tx.$executeRawUnsafe(
        `INSERT INTO plugin_netris.vpc ${VPC_INSERT_COLUMNS} ` +
          `SELECT $1, $2, ${VPC_COPIED_COLUMNS} FROM plugin_netris.vpc WHERE cluster_id = $3`,
        clusterId,
        organizationId,
        source.sourceClusterId,
      );
      await tx.cluster.update({
        where: { id: clusterId },
        data: { providerClusterId: String(source.netrisVpcId) },
      });
    }, ZONE_SITE_TX_OPTIONS);
    const reused = await this.load(clusterId);
    if (!reused) throw new Error(`Reused Netris VPC row for cluster ${clusterId} was not written`);
    return reused;
  }

  private async ensureZoneSite(vpc: NetrisVpcRow, zoneId: string): Promise<void> {
    const site = await this.resolveNetrisSite(zoneId);

    const subnets = await this.netris.getSubnets({ filterByVpc: vpc.netrisVpcId });
    const subnet = subnets.data[0];
    if (!subnet) throw new Error(`Netris VPC ${vpc.netrisVpcId} has no subnet`);
    if (!subnet.sites.some((s) => s.id === site.id)) {
      await this.netris.updateSubnet(subnet.id, { ...subnet, sites: [...subnet.sites, site] });
      this.logger.log(`Added Netris site ${site.name} to subnet ${subnet.id} of VPC ${vpc.netrisVpcId}`);
    }

    const vnet = await this.netris.getVnetById(vpc.netrisVnetId);
    const vnetSites = (vnet.data.sites ?? []).map((s) => ({ id: s.id, name: s.name }));
    if (!vnetSites.some((s) => s.id === site.id)) {
      await this.netris.updateVnet(vpc.netrisVnetId, { sites: [...vnetSites, site] });
      this.logger.log(`Added Netris site ${site.name} to VNet ${vpc.netrisVnetId}`);
    }
  }

  private async warnIfOrgHasSeveralTenants(organizationId: string): Promise<void> {
    try {
      const rows = await this.db.$queryRawUnsafe<unknown[]>(
        'SELECT count(DISTINCT netris_tenant_id)::int AS n FROM plugin_netris.vpc WHERE organization_id = $1',
        organizationId,
      );
      const n = z.array(z.object({ n: z.number() })).parse(rows)[0]?.n ?? 0;
      if (n > 1) {
        this.logger.warn(
          `Org ${organizationId} has ${n} Netris tenants; a concurrent first attach may have created a duplicate`,
        );
      }
    } catch (error) {
      this.logger.warn(`Could not check Netris tenant count for org ${organizationId}: ${message(error)}`);
    }
  }

  private async create(clusterId: string, organizationId: string, zoneId: string): Promise<NetrisVpcRow> {
    const org = await this.db.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
    if (!org) throw new Error(`Organization ${organizationId} not found`);
    const tenantName = org.name;

    const addressPlan = await this.allocateVpcAddressPlan(zoneId);
    const { allocationCidr, subnetCidr, gatewayIp, gatewayCidr } = addressPlan;

    const allocationRoleId = await this.roleId('allocation');
    const primaryRoleId = await this.roleId('primary');
    const customerPrimaryTagId = await this.tagId('customer-primary');
    const northSouthTagId = await this.tagId('north-south');
    const site = await this.resolveNetrisSite(zoneId);

    const ctx: RollbackContext = {};
    try {
      const tenant = await this.netris.createTenant({ name: tenantName });
      const netrisTenantId = tenant.data?.id;
      if (!netrisTenantId) throw new Error('Failed to create Netris tenant');
      ctx.netrisTenantId = netrisTenantId;

      const vpcName = `${tenantName}-${randomUUID()}`;
      const vpc = await this.netris.createVpc({
        name: vpcName,
        adminTenant: { id: netrisTenantId, name: tenantName },
        guestTenant: [],
      });
      const netrisVpcId = vpc.data?.id;
      if (!netrisVpcId) throw new Error('Failed to create Netris VPC');
      ctx.netrisVpcId = netrisVpcId;

      const vrf = await this.db.vrf.create({
        data: { name: `VPC-${netrisVpcId}`, organizationId },
        select: { id: true },
      });
      ctx.vrfId = vrf.id;

      const gatewayIpId = await this.insertIpAddress(gatewayCidr, organizationId, vrf.id);
      ctx.gatewayIpId = gatewayIpId;

      const allocationPrefixId = await this.insertPrefix({
        cidr: allocationCidr,
        organizationId,
        vrfId: vrf.id,
        zoneId,
        roleId: allocationRoleId,
      });
      ctx.allocationPrefixId = allocationPrefixId;
      await this.assignTag(customerPrimaryTagId, allocationPrefixId);

      const subnetPrefixId = await this.insertPrefix({
        cidr: subnetCidr,
        organizationId,
        vrfId: vrf.id,
        zoneId,
        roleId: primaryRoleId,
      });
      ctx.subnetPrefixId = subnetPrefixId;
      await this.assignTag(customerPrimaryTagId, subnetPrefixId);
      await this.assignTag(northSouthTagId, subnetPrefixId);

      const gateway = await this.db.gateway.create({
        data: { vrfId: vrf.id, prefixId: subnetPrefixId, gatewayIpId },
        select: { id: true },
      });
      ctx.gatewayId = gateway.id;

      const allocation = await this.netris.createAllocation({
        name: 'Default Allocation',
        prefix: allocationCidr,
        vpc: { id: netrisVpcId, name: vpcName },
        tenant: { id: netrisTenantId, name: tenantName },
      });
      const netrisAllocationId = allocation.data?.id;
      if (typeof netrisAllocationId !== 'number') {
        throw new Error('Failed to create Netris allocation');
      }
      ctx.netrisAllocationId = netrisAllocationId;

      const subnet = await this.netris.createSubnet({
        name: 'Default North South',
        prefix: subnetCidr,
        vpc: { id: netrisVpcId, name: vpcName },
        tenant: { id: netrisTenantId, name: tenantName },
        sites: [site],
        purpose: 'common',
        defaultGateway: gatewayIp,
        globalRouting: false,
      });
      ctx.netrisSubnetId = subnet.data?.id;

      const vnetUuid = randomUUID();
      // Netris bounds the vnet name column (~41 chars): the org name plus a UUID overflows it, so use the short stable ids and keep the UUID only in tags.
      const vnetName = `${netrisTenantId}-${netrisVpcId}`;
      const vnet = await this.netris.createVnet({
        name: vnetName,
        vpc: { id: netrisVpcId, name: vpcName },
        tenant: { id: netrisTenantId, name: tenantName },
        sites: [site],
        state: 'active',
        gateways: [{ prefix: gatewayCidr }],
        vlan: 'auto',
        tags: [`${netrisVpcId}-${vnetUuid}`],
        portTags: [{ name: vnetName, accessMode: true }],
      });
      const vnetData = Array.isArray(vnet.data) ? vnet.data[0] : vnet.data;
      const netrisVnetId = vnetData?.id;
      if (!netrisVnetId) throw new Error('Failed to create Netris VNET');
      ctx.netrisVnetId = netrisVnetId;

      const acl = await this.netris.createAcl({
        name: `${tenantName}-default-permit`,
        vpc: { id: netrisVpcId, name: vpcName },
        action: 'permit',
        dst_port_from: 1,
        dst_port_to: 65535,
        dst_prefix: '0.0.0.0/0',
        established: 1,
        icmp_type: 1,
        proto: 'all',
        reverse: 'yes',
        src_port_from: 1,
        src_port_to: 65535,
        src_prefix: subnetCidr,
        comment: 'Default permit rule for customer subnet',
      });
      if (acl.id) ctx.netrisAclId = acl.id;

      // One transaction: a failed cluster update must not leave a stale plugin_netris.vpc row.
      await this.db.$transaction(async (tx) => {
        // The Netris objects above took minutes to create in `site`; a mapping write in that time saw no VPC row.
        await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', netrisZoneSiteLockKey(zoneId));
        const mappedSiteId = await storedNetrisId(tx, ZONE_SITE_MAPPING, [zoneId]);
        if (mappedSiteId !== site.id) {
          throw new Error(
            `Zone ${zoneId} was remapped from Netris site ${site.id} while its VPC was being created; retry the provision`,
          );
        }
        await tx.$executeRawUnsafe(
          `INSERT INTO plugin_netris.vpc ${VPC_INSERT_COLUMNS} VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          clusterId,
          organizationId,
          netrisTenantId,
          netrisVpcId,
          netrisVnetId,
          vrf.id,
          allocationPrefixId,
          subnetPrefixId,
          gateway.id,
          gatewayIpId,
        );
        await tx.cluster.update({ where: { id: clusterId }, data: { providerClusterId: String(netrisVpcId) } });
      }, ZONE_SITE_TX_OPTIONS);

      return {
        netrisTenantId,
        netrisVpcId,
        netrisVnetId,
        vrfId: vrf.id,
        allocationPrefixId,
        subnetPrefixId,
        gatewayId: gateway.id,
        gatewayIpId,
      };
    } catch (error) {
      this.logger.error(`VPC creation failed: ${message(error)}`);
      await this.rollback(ctx);
      throw error;
    }
  }

  private async rollback(ctx: RollbackContext): Promise<void> {
    const tryDelete = async (label: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
        this.logger.log(`Rolled back ${label}`);
      } catch (error) {
        this.logger.error(`Failed to roll back ${label}: ${message(error)}`);
      }
    };

    if (ctx.netrisAclId) await tryDelete('Netris ACL', () => this.netris.deleteAcl(ctx.netrisAclId!));
    if (ctx.netrisVnetId) await tryDelete('Netris VNET', () => this.netris.deleteVnet(ctx.netrisVnetId!));
    if (ctx.netrisSubnetId) await tryDelete('Netris subnet', () => this.netris.deleteSubnet(ctx.netrisSubnetId!));
    if (ctx.netrisAllocationId)
      await tryDelete('Netris allocation', () => this.netris.deleteAllocation(ctx.netrisAllocationId!));
    await this.deleteLocalVpcIpam(ctx, tryDelete);
    if (ctx.netrisVpcId) await tryDelete('Netris VPC', () => this.netris.deleteVpc(ctx.netrisVpcId!));
    if (ctx.netrisTenantId) await tryDelete('Netris tenant', () => this.netris.deleteTenant(ctx.netrisTenantId!));
  }

  // Best-effort teardown of the rows create() wrote into boss IPAM. TagAssignment.objectId has no FK to
  // Prefix (bare String), so the tag cleanup before each prefix soft-delete is orphan hygiene, not FK safety.
  private async deleteLocalVpcIpam(
    ids: {
      gatewayId?: string;
      subnetPrefixId?: string;
      allocationPrefixId?: string;
      gatewayIpId?: string;
      vrfId?: string;
    },
    tryDelete: (label: string, fn: () => Promise<unknown>) => Promise<void>,
  ): Promise<void> {
    if (ids.gatewayId) await tryDelete('IPAM gateway', () => this.db.gateway.delete({ where: { id: ids.gatewayId! } }));
    if (ids.subnetPrefixId) {
      await tryDelete('IPAM subnet prefix tag assignments', () =>
        this.db.tagAssignment.deleteMany({ where: { objectType: 'PREFIX', objectId: ids.subnetPrefixId! } }),
      );
      await tryDelete('IPAM subnet prefix', () =>
        this.db.$executeRawUnsafe('UPDATE "Prefix" SET "deletedAt" = now() WHERE id = $1', ids.subnetPrefixId!),
      );
    }
    if (ids.allocationPrefixId) {
      await tryDelete('IPAM allocation prefix tag assignments', () =>
        this.db.tagAssignment.deleteMany({ where: { objectType: 'PREFIX', objectId: ids.allocationPrefixId! } }),
      );
      await tryDelete('IPAM allocation prefix', () =>
        this.db.$executeRawUnsafe('UPDATE "Prefix" SET "deletedAt" = now() WHERE id = $1', ids.allocationPrefixId!),
      );
    }
    if (ids.gatewayIpId)
      await tryDelete('IPAM gateway IP', () =>
        this.db.ipAddress.update({ where: { id: ids.gatewayIpId! }, data: { deletedAt: new Date() } }),
      );
    if (ids.vrfId)
      await tryDelete('IPAM VRF', () =>
        this.db.vrf.update({ where: { id: ids.vrfId! }, data: { deletedAt: new Date() } }),
      );
  }

  private async roleId(slug: string): Promise<string> {
    const role = await this.db.ipamPrefixVlanRole.findUnique({ where: { slug }, select: { id: true } });
    if (!role) throw new Error(`IPAM prefix role '${slug}' not found`);
    return role.id;
  }

  private async tagId(slug: string): Promise<string> {
    const tag = await this.db.tag.findFirst({ where: { slug, organizationId: null }, select: { id: true } });
    if (!tag) throw new Error(`Global tag '${slug}' not found`);
    return tag.id;
  }

  private async assignTag(tagId: string, prefixId: string): Promise<void> {
    await this.db.tagAssignment.upsert({
      where: { tagId_objectType_objectId: { tagId, objectType: 'PREFIX', objectId: prefixId } },
      create: { tagId, objectType: 'PREFIX', objectId: prefixId },
      update: {},
    });
  }

  private async insertPrefix(input: {
    cidr: string;
    organizationId: string;
    vrfId: string;
    zoneId: string;
    roleId: string;
  }): Promise<string> {
    const rows = await this.db.$queryRawUnsafe<{ id: string }[]>(
      'INSERT INTO "Prefix" (id, prefix, status, "createdAt", "updatedAt", "organizationId", "vrfId", "zoneId", "prefixRoleId") ' +
        'VALUES (gen_random_uuid()::text, $1::cidr, \'ACTIVE\'::"PrefixStatus", now(), now(), $2, $3, $4, $5) RETURNING id',
      input.cidr,
      input.organizationId,
      input.vrfId,
      input.zoneId,
      input.roleId,
    );
    return rows[0].id;
  }

  private async insertIpAddress(address: string, organizationId: string, vrfId: string): Promise<string> {
    const rows = await this.db.$queryRawUnsafe<{ id: string }[]>(
      'INSERT INTO "IpAddress" (id, address, status, "createdAt", "updatedAt", "organizationId", "vrfId") ' +
        'VALUES (gen_random_uuid()::text, $1::inet, \'ACTIVE\'::"IpStatus", now(), now(), $2, $3) RETURNING id',
      address,
      organizationId,
      vrfId,
    );
    return rows[0].id;
  }

  private async allocateVpcAddressPlan(zoneId: string): Promise<VpcAddressPlan> {
    const usedSubnetCidrs = await this.loadUsedVpcSubnetCidrs(zoneId);
    const subnetCidr = selectNextVpcSubnet({
      allocationCidr: this.config.allocationCidr,
      requestedSubnetCidr: this.config.subnetCidr,
      usedSubnetCidrs,
    });
    const gatewayIp = deriveGatewayIpForSubnet({
      requestedSubnetCidr: this.config.subnetCidr,
      requestedGatewayIp: this.config.gatewayIp,
      allocatedSubnetCidr: subnetCidr,
    });
    const gatewayCidr = `${gatewayIp}/${subnetCidr.split('/')[1]}`;

    return {
      allocationCidr: this.config.allocationCidr,
      subnetCidr,
      gatewayIp,
      gatewayCidr,
    };
  }

  private async loadUsedVpcSubnetCidrs(zoneId: string): Promise<string[]> {
    const rows = await this.db.$queryRawUnsafe<{ cidr: string }[]>(
      'SELECT p.prefix::text AS cidr ' +
        'FROM plugin_netris.vpc v ' +
        'JOIN "Prefix" p ON p.id = v.subnet_prefix_id ' +
        'WHERE p."deletedAt" IS NULL AND p."zoneId" = $1',
      zoneId,
    );
    return rows.map((row) => row.cidr);
  }

  async resolveNetrisSite(zoneId: string): Promise<{ id: number; name: string }> {
    return resolveByStoredNetrisId(this.db, ZONE_SITE_MAPPING, {
      key: [zoneId],
      kind: 'site',
      owner: `zone ${zoneId}`,
      list: async () => (await this.netris.getSites()).data.map(({ id, name }) => ({ id, name })),
      fallbackName: async () => netrisZoneSiteFallbackName(zoneId, await this.loadZoneUuidSuffix(zoneId)),
      logger: this.logger,
    });
  }

  private async loadZoneUuidSuffix(zoneId: string): Promise<string | null> {
    const zone = await this.db.zone.findUnique({ where: { id: zoneId }, select: { uuidSuffix: true } });
    if (!zone) throw new Error(`Zone ${zoneId} not found`);
    return zone.uuidSuffix;
  }
}

/** The name of the Netris site a zone uses while no site id is stored for it. */
export function netrisZoneSiteFallbackName(zoneId: string, uuidSuffix: string | null): string {
  return `S-${netrisZoneSuffix(zoneId, uuidSuffix)}`;
}

/** The fallback site and server-cluster template names derive from the zone's uuidSuffix. */
export function netrisZoneSuffix(zoneId: string, uuidSuffix: string | null): string {
  if (!uuidSuffix) throw new Error(`Zone ${zoneId} has no uuidSuffix; cannot derive its Netris names`);
  return uuidSuffix;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const PG_UNIQUE_VIOLATION = '23505';
const VPC_CLUSTER_UNIQUE_INDEX = 'vpc_cluster_id_key';

function isVpcClusterConflict(error: unknown): boolean {
  const adapterMessage = driverAdapterUniqueViolationMessage(error);
  if (adapterMessage !== null) return adapterMessage.includes(VPC_CLUSTER_UNIQUE_INDEX);
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') {
      const target = error.meta?.target;
      if (Array.isArray(target)) return target.includes('cluster_id') || target.includes('clusterId');
      return String(target ?? '').includes(VPC_CLUSTER_UNIQUE_INDEX);
    }
    if (error.code === 'P2010') {
      const code = extractPgCode(error.meta);
      if (code === PG_UNIQUE_VIOLATION) {
        const details = `${extractMessage(error.meta)} ${extractPgDetail(error.meta)}`;
        return (
          details.includes(VPC_CLUSTER_UNIQUE_INDEX) ||
          details.includes('plugin_netris.vpc') ||
          details.includes('cluster_id')
        );
      }
    }
  }
  if (error instanceof Error) {
    const causeCode = extractPgCode(error.cause);
    if (causeCode === PG_UNIQUE_VIOLATION) {
      const details = `${extractMessage(error.cause)} ${extractPgDetail(error.cause)}`;
      return (
        details.includes(VPC_CLUSTER_UNIQUE_INDEX) ||
        details.includes('plugin_netris.vpc') ||
        details.includes('cluster_id')
      );
    }
  }
  return false;
}

function extractPgCode(meta: unknown): string | null {
  if (!meta || typeof meta !== 'object') return null;
  const code = Reflect.get(meta, 'code');
  return typeof code === 'string' ? code : null;
}

function extractMessage(meta: unknown): string {
  if (!meta || typeof meta !== 'object') return '';
  const message = Reflect.get(meta, 'message');
  return typeof message === 'string' ? message : '';
}

function extractPgDetail(meta: unknown): string {
  if (!meta || typeof meta !== 'object') return '';
  const detail = Reflect.get(meta, 'detail');
  return typeof detail === 'string' ? detail : '';
}

interface ParsedIpv4Cidr {
  network: bigint;
  mask: number;
}

export function selectNextVpcSubnet(input: {
  allocationCidr: string;
  requestedSubnetCidr: string;
  usedSubnetCidrs: string[];
}): string {
  const allocation = parseIpv4Cidr(input.allocationCidr);
  const requestedSubnet = parseIpv4Cidr(input.requestedSubnetCidr);

  if (requestedSubnet.mask < allocation.mask) {
    throw new Error(
      `Invalid Netris config: subnet ${input.requestedSubnetCidr} must be inside allocation ${input.allocationCidr}`,
    );
  }
  if (!containsNetwork(allocation, requestedSubnet.network)) {
    throw new Error(
      `Invalid Netris config: subnet ${input.requestedSubnetCidr} must be inside allocation ${input.allocationCidr}`,
    );
  }

  const subnetSize = networkSize(requestedSubnet.mask);
  const allocationSize = networkSize(allocation.mask);
  const maxSubnets = allocationSize / subnetSize;
  const offsetFromPoolStart = requestedSubnet.network - allocation.network;
  if (offsetFromPoolStart % subnetSize !== 0n) {
    throw new Error(
      `Invalid Netris config: subnet ${input.requestedSubnetCidr} is not aligned to ${requestedSubnet.mask} within ${input.allocationCidr}`,
    );
  }

  const startIndex = Number(offsetFromPoolStart / subnetSize);
  const usedStarts = new Set<bigint>(
    input.usedSubnetCidrs
      .map((cidr) => {
        const parsed = parseIpv4Cidr(cidr);
        return parsed.mask === requestedSubnet.mask ? parsed.network : null;
      })
      .filter((network): network is bigint => network !== null),
  );

  for (let step = 0; step < Number(maxSubnets); step += 1) {
    const candidateIndex = (startIndex + step) % Number(maxSubnets);
    const candidateNetwork = allocation.network + BigInt(candidateIndex) * subnetSize;
    if (!usedStarts.has(candidateNetwork)) {
      return `${formatIpv4(candidateNetwork)}/${requestedSubnet.mask}`;
    }
  }

  throw new Error(
    `No available ${requestedSubnet.mask}-bit subnet remains in configured Netris allocation pool ${input.allocationCidr} for this zone`,
  );
}

export function deriveGatewayIpForSubnet(input: {
  requestedSubnetCidr: string;
  requestedGatewayIp: string;
  allocatedSubnetCidr: string;
}): string {
  const requestedSubnet = parseIpv4Cidr(input.requestedSubnetCidr);
  const allocatedSubnet = parseIpv4Cidr(input.allocatedSubnetCidr);
  const requestedGateway = parseIpv4Address(input.requestedGatewayIp);
  if (!containsNetwork(requestedSubnet, requestedGateway)) {
    throw new Error(
      `Invalid Netris config: gateway ${input.requestedGatewayIp} must be inside subnet ${input.requestedSubnetCidr}`,
    );
  }

  const gatewayOffset = requestedGateway - requestedSubnet.network;
  const allocatedGateway = allocatedSubnet.network + gatewayOffset;
  const allocatedSubnetEnd = allocatedSubnet.network + networkSize(allocatedSubnet.mask) - 1n;
  if (allocatedGateway > allocatedSubnetEnd) {
    throw new Error(
      `Derived gateway ${formatIpv4(allocatedGateway)} falls outside allocated subnet ${input.allocatedSubnetCidr}`,
    );
  }
  return formatIpv4(allocatedGateway);
}

function containsNetwork(cidr: ParsedIpv4Cidr, address: bigint): boolean {
  const end = cidr.network + networkSize(cidr.mask) - 1n;
  return address >= cidr.network && address <= end;
}

function networkSize(mask: number): bigint {
  return 1n << BigInt(32 - mask);
}

function parseIpv4Cidr(cidr: string): ParsedIpv4Cidr {
  const [rawAddress, rawMask] = cidr.split('/');
  if (!rawAddress || !rawMask) throw new Error(`Invalid CIDR '${cidr}'`);
  const mask = Number(rawMask);
  if (!Number.isInteger(mask) || mask < 0 || mask > 32) {
    throw new Error(`Invalid CIDR mask '${rawMask}' in '${cidr}'`);
  }
  const address = parseIpv4Address(rawAddress);
  const maskBits = mask === 0 ? 0n : ((1n << BigInt(mask)) - 1n) << BigInt(32 - mask);
  const network = address & maskBits;
  if (address !== network) {
    throw new Error(`CIDR '${cidr}' is not a network address; expected '${formatIpv4(network)}/${mask}'`);
  }
  return { network, mask };
}

function parseIpv4Address(value: string): bigint {
  const octets = value.split('.');
  if (octets.length !== 4) throw new Error(`Invalid IPv4 address '${value}'`);
  let address = 0n;
  for (const octet of octets) {
    if (!/^\d+$/.test(octet)) throw new Error(`Invalid IPv4 address '${value}'`);
    const parsed = Number(octet);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 255) {
      throw new Error(`Invalid IPv4 address '${value}'`);
    }
    address = (address << 8n) + BigInt(parsed);
  }
  return address;
}

function formatIpv4(address: bigint): string {
  return [
    Number((address >> 24n) & 255n),
    Number((address >> 16n) & 255n),
    Number((address >> 8n) & 255n),
    Number(address & 255n),
  ].join('.');
}
