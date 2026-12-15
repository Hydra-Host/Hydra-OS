import { PLUGIN_PRISMA_CLIENT, PLUGIN_REQUEST_CONTEXT, type PluginRequestContext } from '@hydrahost/plugin-sdk';
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@repo/database';
import { z } from 'zod';

import type { NetrisNetworkType, NetrisZoneMappingList, ZoneServerClusterTemplate, ZoneSite } from '../schemas';
import { NetrisClient } from './netris-client';
import { ZONE_SERVER_CLUSTER_TEMPLATE_MAPPING } from './netris-device.service';
import { deleteNetrisId, replaceNetrisId, storedNetrisId } from './netris-id-mapping';
import {
  netrisZoneSiteFallbackName,
  netrisZoneSiteLockKey,
  ZONE_SITE_MAPPING,
  ZONE_SITE_TX_OPTIONS,
} from './netris-vpc.service';

const StoredSiteSchema = z.object({ zoneId: z.string(), netrisSiteId: z.number() });
const StoredTemplateSchema = z.object({ zoneId: z.string(), networkType: z.string(), netrisTemplateId: z.number() });
const NetrisTemplateSchema = z.object({ id: z.number(), name: z.string() });

@Injectable()
export class NetrisMappingService {
  private readonly logger = new Logger(NetrisMappingService.name);

  constructor(
    @Inject(PLUGIN_PRISMA_CLIENT) private readonly db: PrismaClient,
    private readonly netris: NetrisClient,
    @Inject(PLUGIN_REQUEST_CONTEXT) private readonly ctx: PluginRequestContext,
  ) {}

  async listZoneMappings(): Promise<NetrisZoneMappingList> {
    const [zones, siteRows, templateRows] = await Promise.all([
      this.db.zone.findMany({ where: { deletedAt: null }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
      this.db.$queryRawUnsafe<unknown[]>(
        'SELECT zone_id AS "zoneId", netris_site_id AS "netrisSiteId" FROM plugin_netris.zone_site',
      ),
      this.db.$queryRawUnsafe<unknown[]>(
        'SELECT zone_id AS "zoneId", network_type AS "networkType", netris_template_id AS "netrisTemplateId" ' +
          'FROM plugin_netris.zone_server_cluster_template ORDER BY network_type',
      ),
    ]);
    const sites = new Map(
      z
        .array(StoredSiteSchema)
        .parse(siteRows)
        .map((row) => [row.zoneId, row.netrisSiteId]),
    );
    const templates = z.array(StoredTemplateSchema).parse(templateRows);
    return {
      zones: zones.map((zone) => ({
        zoneId: zone.id,
        zoneName: zone.name,
        netrisSiteId: sites.get(zone.id) ?? null,
        serverClusterTemplates: templates
          .filter((row) => row.zoneId === zone.id)
          .map(({ networkType, netrisTemplateId }) => ({ networkType, netrisTemplateId })),
      })),
    };
  }

  async setZoneSite(zoneId: string, netrisSiteId: number): Promise<ZoneSite> {
    const zone = await this.requireActiveZone(zoneId);
    const sites = (await this.netris.getSites()).data;
    const site = sites.find((candidate) => candidate.id === netrisSiteId);
    if (!site) throw new BadRequestException(`Netris lists no site with id ${netrisSiteId}`);
    // A zone with no uuidSuffix has no site by name, and must still take one by id.
    const fallbackName = zone.uuidSuffix === null ? null : netrisZoneSiteFallbackName(zoneId, zone.uuidSuffix);
    const fallbackSiteId = sites.find((candidate) => candidate.name === fallbackName)?.id ?? null;

    const previous = await this.withZoneSiteLock(zoneId, async (tx) => {
      const stored = await storedNetrisId(tx, ZONE_SITE_MAPPING, [zoneId]);
      // With no stored row, a VPC of the zone was created in the site its name resolves to.
      const vpcSiteId = stored ?? fallbackSiteId;
      if (netrisSiteId !== vpcSiteId && (await this.zoneHasVpc(tx, zoneId))) {
        throw new ConflictException(
          `Zone ${zoneId} has a VPC in Netris site ${vpcSiteId ?? 'unknown'}; it cannot move to site ${netrisSiteId}`,
        );
      }
      await replaceNetrisId(tx, ZONE_SITE_MAPPING, [zoneId], netrisSiteId);
      return stored;
    });
    this.audit('netris.zone-site.set', { zoneId, netrisSiteId, previousNetrisSiteId: previous });
    return { zoneId, netrisSiteId, netrisSiteName: site.name };
  }

  async deleteZoneSite(zoneId: string): Promise<void> {
    await this.requireActiveZone(zoneId);
    const previous = await this.withZoneSiteLock(zoneId, async (tx) => {
      const stored = await storedNetrisId(tx, ZONE_SITE_MAPPING, [zoneId]);
      if (stored === null) throw new NotFoundException(`Zone ${zoneId} has no Netris site mapping`);
      if (await this.zoneHasVpc(tx, zoneId)) {
        throw new ConflictException(`Zone ${zoneId} has a VPC in Netris site ${stored}; its mapping cannot be removed`);
      }
      await deleteNetrisId(tx, ZONE_SITE_MAPPING, [zoneId]);
      return stored;
    });
    this.audit('netris.zone-site.delete', { zoneId, previousNetrisSiteId: previous });
  }

  async setZoneServerClusterTemplate(
    zoneId: string,
    networkType: NetrisNetworkType,
    netrisTemplateId: number,
  ): Promise<ZoneServerClusterTemplate> {
    await this.requireActiveZone(zoneId);
    const templates = await this.netris.getServerClusterTemplates();
    const template = z
      .array(NetrisTemplateSchema)
      .parse(templates.data)
      .find((candidate) => candidate.id === netrisTemplateId);
    if (!template) {
      throw new BadRequestException(`Netris lists no server cluster template with id ${netrisTemplateId}`);
    }

    const key = [zoneId, networkType];
    const previous = await storedNetrisId(this.db, ZONE_SERVER_CLUSTER_TEMPLATE_MAPPING, key);
    await replaceNetrisId(this.db, ZONE_SERVER_CLUSTER_TEMPLATE_MAPPING, key, netrisTemplateId);
    this.audit('netris.zone-server-cluster-template.set', {
      zoneId,
      networkType,
      netrisTemplateId,
      previousNetrisTemplateId: previous,
    });
    return { zoneId, networkType, netrisTemplateId, netrisTemplateName: template.name };
  }

  async deleteZoneServerClusterTemplate(zoneId: string, networkType: NetrisNetworkType): Promise<void> {
    await this.requireActiveZone(zoneId);
    const key = [zoneId, networkType];
    const previous = await storedNetrisId(this.db, ZONE_SERVER_CLUSTER_TEMPLATE_MAPPING, key);
    if (previous === null) {
      throw new NotFoundException(`Zone ${zoneId} has no Netris server cluster template mapping for ${networkType}`);
    }
    await deleteNetrisId(this.db, ZONE_SERVER_CLUSTER_TEMPLATE_MAPPING, key);
    this.audit('netris.zone-server-cluster-template.delete', {
      zoneId,
      networkType,
      previousNetrisTemplateId: previous,
    });
  }

  private async requireActiveZone(zoneId: string): Promise<{ uuidSuffix: string | null }> {
    const zone = await this.db.zone.findUnique({
      where: { id: zoneId },
      select: { deletedAt: true, uuidSuffix: true },
    });
    if (!zone || zone.deletedAt !== null) throw new NotFoundException(`Zone ${zoneId} not found`);
    return { uuidSuffix: zone.uuidSuffix };
  }

  // The VPC insert takes the same lock and re-reads the mapping, so the check and the write cannot interleave with it.
  private withZoneSiteLock<T>(zoneId: string, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', netrisZoneSiteLockKey(zoneId));
      return work(tx);
    }, ZONE_SITE_TX_OPTIONS);
  }

  // A VPC's Netris objects live in the site it was created in, so a zone with one cannot change site.
  private async zoneHasVpc(tx: Prisma.TransactionClient, zoneId: string): Promise<boolean> {
    const rows = await tx.$queryRawUnsafe<unknown[]>(
      'SELECT EXISTS (SELECT 1 FROM plugin_netris.vpc v JOIN "Cluster" c ON c.id = v.cluster_id ' +
        'WHERE c."zoneId" = $1) AS "hasVpc"',
      zoneId,
    );
    return z.array(z.object({ hasVpc: z.boolean() })).parse(rows)[0]?.hasVpc ?? false;
  }

  private audit(action: string, extra: Record<string, unknown>): void {
    this.logger.log({ action, ...this.ctx.buildAuditPayload(extra) });
  }
}
