import { getPluginConfigToken, PLUGIN_PRISMA_CLIENT } from '@hydrahost/plugin-sdk';
import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaClient, ZoneEastWestNetworkType, ZoneInfinibandPartitionManager } from '@repo/database';
import { allocateIpInPrefix } from '@repo/ipam';
import { getErrorMessage } from '@repo/utils';
import { z } from 'zod';

import type { NetrisConfig } from '../schemas';
import { DefaultHostConfigMissingException } from './default-host-config-missing.exception';
import { NetrisClient } from './netris-client';
import { NetrisClusterBatcher } from './netris-cluster-batcher';
import { resolveByStoredNetrisId, type NetrisIdMapping } from './netris-id-mapping';
import { NetrisVpcService, netrisZoneSuffix, type NetrisVpcRow } from './netris-vpc.service';
import { SagaExecutor } from './saga-executor';

const NETRIS_CONFIG = getPluginConfigToken('netris');

const VNET_TAG_PREFIXES = ['iface.eth9=', 'iface.eth10=', 'iface.eth13=', 'iface.eth14='] as const;

const UNASSIGN_STEPS = [
  'delete_nat_rule',
  'delete_public_ip',
  'delete_private_ip',
  'create_default_ip',
  'unassign_from_vnet',
  'remove_from_cluster',
  'unassign_db_cluster',
] as const;
type UnassignStep = (typeof UNASSIGN_STEPS)[number];
type RawSqlExecutor = Pick<PrismaClient, '$executeRawUnsafe'>;

const NETRIS_CLUSTER_TX_TIMEOUT_MS = 120_000;
const NETRIS_CLUSTER_CONFIRM_TIMEOUT_MS = 30_000;
const NETRIS_CLUSTER_CONFIRM_INTERVAL_MS = 1_000;

export const netrisClusterLockKey = (clusterId: string) => `netris-cluster:${clusterId}`;

interface AssignmentIpState {
  id: string;
  address: string;
}

const ClusterTemplateSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    vnets: z
      .array(
        z
          .object({
            ipv4Gateway: z.string().optional(),
            ipv6Gateway: z.string().optional(),
            postfix: z.string().optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();
const StoredServerClusterSchema = z.object({ netrisServerClusterId: z.number() });
export const ZONE_SERVER_CLUSTER_TEMPLATE_MAPPING: NetrisIdMapping = {
  table: 'plugin_netris.zone_server_cluster_template',
  keyColumns: ['zone_id', 'network_type'],
  idColumn: 'netris_template_id',
};

const ServerClusterSchema = z
  .object({
    id: z.number(),
    name: z.string().optional(),
    admin: z.object({ id: z.number() }).partial().passthrough().optional(),
    vpc: z.object({ id: z.number() }).partial().passthrough().optional(),
    site: z.object({ id: z.number() }).partial().passthrough().optional(),
    servers: z
      .array(z.object({ id: z.number(), name: z.string().optional(), shared: z.boolean().optional() }).passthrough())
      .optional(),
  })
  .passthrough();

export interface AssignContext {
  deploymentId: string;
  deviceId: string;
  organizationId: string;
  zoneId: string;
  clusterId: string;
  vpc: NetrisVpcRow;
}

interface NetrisClusterAdd {
  kind: 'add';
  ctx: AssignContext;
  netrisServerId: number;
  networkType: string;
  uuidSuffix: string | null;
}
type NetrisClusterChange = NetrisClusterAdd | { kind: 'remove'; netrisServerId: number };

@Injectable()
export class NetrisDeviceService {
  private readonly logger = new Logger(NetrisDeviceService.name);
  private readonly clusterBatcher = new NetrisClusterBatcher<NetrisClusterChange>(
    (lockKey, fn) => this.withClusterLock(lockKey, fn),
    this.logger,
  );

  constructor(
    @Inject(PLUGIN_PRISMA_CLIENT) private readonly db: PrismaClient,
    @Inject(NETRIS_CONFIG) private readonly config: NetrisConfig,
    private readonly netris: NetrisClient,
    private readonly vpcService: NetrisVpcService,
  ) {}

  async assign(ctx: AssignContext): Promise<void> {
    const iface = await this.findNorthSouthInterface(ctx.deviceId);
    if (!iface) throw new NotFoundException(`No north-south interface for device ${ctx.deviceId}`);

    if (!ctx.vpc.subnetPrefixId) throw new Error(`VPC for cluster ${ctx.clusterId} has no subnet prefix`);
    // Resolved before the soft-delete below, so a zone with no NAT prefix fails before any address write.
    const natPrefixes = await this.findZoneNatPrefixes(ctx.zoneId);
    if (natPrefixes.length === 0) throw new Error(`No 'nat'-role prefix in zone ${ctx.zoneId}`);
    const netrisServerId = await this.resolveNetrisServerId(ctx.deviceId);
    const deployment = await this.db.deployment.findUnique({
      where: { id: ctx.deploymentId },
      select: { privateIpAddressId: true, publicIpAddressId: true },
    });
    if (!deployment) throw new Error(`Deployment ${ctx.deploymentId} not found`);

    const hasExistingPrivate = deployment.privateIpAddressId !== null;
    const hasExistingPublic = deployment.publicIpAddressId !== null;
    if (hasExistingPrivate !== hasExistingPublic) {
      throw new Error(
        `Deployment ${ctx.deploymentId} has a partial network assignment ` +
          `(private=${deployment.privateIpAddressId ?? 'null'}, public=${deployment.publicIpAddressId ?? 'null'}); ` +
          'run unassign cleanup before retrying assign',
      );
    }

    const natRule = await this.loadNatRule(ctx.deploymentId);
    const initialNetworkConfig = {
      privateIpAddressId: deployment.privateIpAddressId,
      publicIpAddressId: deployment.publicIpAddressId,
      natRuleId: natRule.natRuleId,
      hasNatRuleRow: natRule.exists,
    };

    const state: { privateIp?: AssignmentIpState; publicIp?: AssignmentIpState; natRuleId?: number } = {};
    if (deployment.privateIpAddressId && deployment.publicIpAddressId) {
      state.privateIp = await this.loadActiveIpAddress(deployment.privateIpAddressId);
      state.publicIp = await this.loadActiveIpAddress(deployment.publicIpAddressId);
      state.natRuleId = natRule.natRuleId ?? undefined;
    }

    const nsInterfaceIds = await this.findNorthSouthInterfaceIds(ctx.deviceId);
    let clearedRows: { id: string; natInsideId: string | null }[] = [];

    const created = { privateIp: false, publicIp: false, natRule: false };
    const saga = new SagaExecutor(this.logger);
    await saga.run([
      {
        // Soft-delete, not detach: a detached row stays active and permanently consumes a prefix address.
        // Runs inside the saga so a later failure restores the inventory rows instead of losing them.
        name: 'clear_ns_inventory',
        execute: async () => {
          const live = await this.db.ipAddress.findMany({
            where: {
              interfaceId: { in: nsInterfaceIds },
              deletedAt: null,
              ...(deployment.privateIpAddressId ? { id: { not: deployment.privateIpAddressId } } : {}),
            },
            select: { id: true, natInsideId: true },
          });
          if (live.length === 0) return;
          await this.db.ipAddress.updateMany({
            where: { id: { in: live.map((row) => row.id) } },
            data: { deletedAt: new Date(), natInsideId: null },
          });
          clearedRows = live;
          this.logger.log(`Released ${live.length} north-south inventory address(es) on device ${ctx.deviceId}`);
        },
        compensate: async () => {
          if (clearedRows.length === 0) return;
          for (const row of clearedRows) {
            await this.db.ipAddress.update({
              where: { id: row.id },
              data: { deletedAt: null, natInsideId: row.natInsideId },
            });
          }
          this.logger.log(`Restored ${clearedRows.length} north-south inventory address(es) on device ${ctx.deviceId}`);
        },
      },
      {
        name: 'create_private_ip',
        execute: async () => {
          if (state.privateIp) return;
          state.privateIp = await this.db.$transaction((tx) =>
            allocateIpInPrefix(tx, {
              prefixId: ctx.vpc.subnetPrefixId!,
              organizationId: ctx.organizationId,
              interfaceId: iface.id,
            }),
          );
          created.privateIp = true;
        },
        compensate: () => (created.privateIp ? this.releaseIp(state.privateIp?.id) : Promise.resolve()),
      },
      {
        name: 'create_public_ip',
        execute: async () => {
          if (state.publicIp) return;
          state.publicIp = await this.allocatePublicIp(
            ctx.zoneId,
            natPrefixes,
            ctx.organizationId,
            state.privateIp!.id,
          );
          created.publicIp = true;
        },
        compensate: () => (created.publicIp ? this.releaseIp(state.publicIp?.id) : Promise.resolve()),
      },
      {
        name: 'create_dnat_rule',
        execute: async () => {
          if (state.natRuleId) return;
          state.natRuleId = await this.createDnatRule(ctx, state.publicIp!.address, state.privateIp!.address);
          created.natRule = true;
        },
        compensate: async () => {
          if (created.natRule && state.natRuleId) await this.netris.deleteNatRule(state.natRuleId);
        },
      },
      {
        name: 'save_network_config',
        execute: async () => {
          await this.db.deployment.update({
            where: { id: ctx.deploymentId },
            data: { privateIpAddressId: state.privateIp!.id, publicIpAddressId: state.publicIp!.id },
          });
          await this.db.$executeRawUnsafe(
            'INSERT INTO plugin_netris.deployment_netris (deployment_id, netris_nat_rule_id) VALUES ($1, $2) ' +
              'ON CONFLICT (deployment_id) DO UPDATE SET netris_nat_rule_id = $2, updated_at = now()',
            ctx.deploymentId,
            state.natRuleId ?? null,
          );
        },
        compensate: async () => {
          await this.db.deployment.update({
            where: { id: ctx.deploymentId },
            data: {
              privateIpAddressId: initialNetworkConfig.privateIpAddressId,
              publicIpAddressId: initialNetworkConfig.publicIpAddressId,
            },
          });
          if (initialNetworkConfig.hasNatRuleRow) {
            await this.db.$executeRawUnsafe(
              'UPDATE plugin_netris.deployment_netris SET netris_nat_rule_id = $2, updated_at = now() WHERE deployment_id = $1',
              ctx.deploymentId,
              initialNetworkConfig.natRuleId,
            );
            return;
          }
          await this.db.$executeRawUnsafe(
            'DELETE FROM plugin_netris.deployment_netris WHERE deployment_id = $1',
            ctx.deploymentId,
          );
        },
      },
      {
        name: 'assign_to_vnet',
        execute: () => this.assignDeviceToVnet(netrisServerId, ctx.vpc.netrisVnetId),
        compensate: () => this.resetDeviceVnet(netrisServerId, ctx.zoneId),
      },
      {
        name: 'assign_to_cluster',
        execute: () => this.assignServerToNetrisCluster(ctx, netrisServerId),
        compensate: () => this.removeServerFromNetrisCluster(ctx.clusterId, netrisServerId),
      },
    ]);

    this.logger.log(
      `Assigned device ${ctx.deviceId} to cluster ${ctx.clusterId} (private ${state.privateIp!.address}, public ${state.publicIp!.address})`,
    );
  }

  async assertDeviceMapped(deviceId: string): Promise<void> {
    await this.resolveNetrisServerId(deviceId);
  }

  async unassign(
    deploymentId: string,
    deviceId: string,
    organizationId: string,
    zoneId: string,
    clusterIdHint?: string,
  ): Promise<void> {
    const checkpoint = await this.loadCheckpoint(deploymentId);
    const done = new Set(checkpoint);
    const mark = (step: UnassignStep) => this.markCheckpoint(deploymentId, step);

    const deployment = await this.db.deployment.findUnique({
      where: { id: deploymentId },
      select: { publicIpAddressId: true, privateIpAddressId: true },
    });
    const { natRuleId } = await this.loadNatRule(deploymentId);

    // Customer isolation runs before the default-host checks so a zone or device config gap never leaves the
    // customer's DNAT rule and addresses live; the checkpoints let a retry after the fix skip the finished teardown.
    if (!done.has('delete_nat_rule')) {
      if (natRuleId !== null) {
        try {
          await this.netris.deleteNatRule(natRuleId);
        } catch {
          this.logger.warn(`NAT rule ${natRuleId} already deleted or not found`);
        }
      }
      await mark('delete_nat_rule');
    }

    if (!done.has('delete_public_ip')) {
      await this.releaseIp(deployment?.publicIpAddressId ?? undefined);
      await mark('delete_public_ip');
    }
    if (!done.has('delete_private_ip')) {
      await this.releaseIp(deployment?.privateIpAddressId ?? undefined);
      await mark('delete_private_ip');
    }

    let defaultIpPending = false;
    if (!done.has('create_default_ip')) {
      // False = checkpoint-write failed after a successful allocation (swallowed, teardown continues below);
      // a thrown config-gap or ipam error aborts unassign() here instead, before the Netris-side steps.
      defaultIpPending = !(await this.ensureDefaultIp(deploymentId, deviceId, zoneId));
    }

    if (!done.has('unassign_from_vnet')) {
      const netrisServerId = await this.resolveNetrisServerId(deviceId);
      await this.resetDeviceVnet(netrisServerId, zoneId);
      await mark('unassign_from_vnet');
    }
    if (!done.has('remove_from_cluster')) {
      if (await this.hydraOsManagesInfinibandPartitions(zoneId)) {
        this.logger.log(
          `Zone ${zoneId} manages InfiniBand partitions through Hydra OS; skipping Netris cluster removal for deployment ${deploymentId}`,
        );
      } else {
        const netrisServerId = await this.resolveNetrisServerId(deviceId);
        const clusterId = clusterIdHint ?? (await this.clusterIdForDeploymentOrNull(deploymentId));
        if (clusterId) {
          await this.removeServerFromNetrisCluster(clusterId, netrisServerId);
        } else {
          this.logger.warn(`No cluster membership for deployment ${deploymentId}; skipping Netris cluster removal`);
        }
      }
      await mark('remove_from_cluster');
    }
    if (!done.has('unassign_db_cluster')) {
      await this.db.deployment.update({
        where: { id: deploymentId },
        data: { publicIpAddressId: null, privateIpAddressId: null },
      });
      await this.db.clusterDeployment.deleteMany({ where: { deploymentId } });
      await this.db.$executeRawUnsafe(
        'DELETE FROM plugin_netris.deployment_netris WHERE deployment_id = $1',
        deploymentId,
      );
      await mark('unassign_db_cluster');
    }

    if (defaultIpPending) return;
    await this.db.$executeRawUnsafe(
      "UPDATE plugin_netris.netris_checkpoint SET status = 'completed', updated_at = now() WHERE deployment_id = $1",
      deploymentId,
    );
  }

  // Reuse beats allocate: a fresh placeholder per cycle leaks a default-host address. Config gaps throw
  // DefaultHostConfigMissingException (409); returns false only when checkpoint-write failed after allocation.
  private async ensureDefaultIp(deploymentId: string, deviceId: string, zoneId: string): Promise<boolean> {
    const prefix = await this.findDefaultHostPrefix(zoneId);
    if (!prefix) {
      throw new DefaultHostConfigMissingException(
        `Zone ${zoneId} has no prefix tagged default-host-primary`,
        'add one',
      );
    }
    const nsInterfaceIds = await this.findNorthSouthInterfaceIds(deviceId);

    let checkpointPersisted = true;
    await this.db.$transaction(async (tx) => {
      const [reassigned] = await tx.$queryRawUnsafe<{ reassigned: boolean }[]>(
        'SELECT EXISTS (SELECT 1 FROM "IpAddress" ip JOIN "Deployment" d ON d."privateIpAddressId" = ip.id ' +
          'WHERE ip."interfaceId" = ANY($1::text[]) AND ip."deletedAt" IS NULL AND d."endDate" IS NULL AND d.id <> $2) AS "reassigned"',
        nsInterfaceIds,
        deploymentId,
      );
      if (reassigned?.reassigned) {
        this.logger.warn(
          `Device ${deviceId} north-south interface already carries another live deployment's private IP; ` +
            `not recreating the default IP for deployment ${deploymentId}`,
        );
      } else {
        const [held] = await tx.$queryRawUnsafe<{ count: number }[]>(
          'SELECT count(*)::int AS "count" FROM "IpAddress" WHERE "deletedAt" IS NULL AND "interfaceId" = ANY($1::text[]) ' +
            'AND address <<= (SELECT prefix FROM "Prefix" WHERE id = $2)',
          nsInterfaceIds,
          prefix.id,
        );
        if (held?.count === 0) {
          const iface = await this.findNorthSouthInterface(deviceId);
          if (!iface) {
            throw new DefaultHostConfigMissingException(
              `Device ${deviceId} has no north-south interface`,
              'tag one north-south',
            );
          }
          try {
            await allocateIpInPrefix(tx, {
              prefixId: prefix.id,
              // The placeholder outlives the customer: it is owned by the prefix's organization, not the departing one.
              organizationId: prefix.organizationId,
              interfaceId: iface.id,
            });
          } catch (error) {
            // Narrow match on the resolved prefix only, so other ipam allocator errors stay 500s.
            if (
              error instanceof Error &&
              error.message.includes(`Prefix ${prefix.id} (`) &&
              error.message.includes('has no available addresses')
            ) {
              throw new DefaultHostConfigMissingException(
                `Every prefix tagged default-host-primary in zone ${zoneId} is full`,
                'free an address or add a prefix',
              );
            }
            throw error;
          }
        }
      }
      try {
        await this.markCheckpointWithClient(tx, deploymentId, 'create_default_ip');
      } catch (error) {
        checkpointPersisted = false;
        this.logger.error(
          `Allocated default IP for deployment ${deploymentId} but failed to record the create_default_ip ` +
            `checkpoint; a retry will re-evaluate this step: ${getErrorMessage(error)}`,
        );
      }
    });
    return checkpointPersisted;
  }

  // Public space is globally unique, so each candidate prefix is tried in order and used addresses count
  // across VRFs; only all-exhausted fails.
  private async allocatePublicIp(
    zoneId: string,
    prefixes: Array<{ id: string }>,
    organizationId: string,
    privateIpId: string,
  ): Promise<AssignmentIpState> {
    for (const prefix of prefixes) {
      try {
        return await this.db.$transaction((tx) =>
          allocateIpInPrefix(tx, {
            prefixId: prefix.id,
            organizationId,
            natInsideId: privateIpId,
            consumeAcrossVrfs: true,
          }),
        );
      } catch (error) {
        if (error instanceof Error && error.message.includes('has no available addresses')) {
          this.logger.warn(`NAT prefix ${prefix.id} is exhausted (zone ${zoneId})`);
          continue;
        }
        throw error;
      }
    }
    throw new Error(`No available IP addresses in any NAT prefix for zone ${zoneId}`);
  }

  private async createDnatRule(ctx: AssignContext, publicAddress: string, privateAddress: string): Promise<number> {
    const site = await this.vpcService.resolveNetrisSite(ctx.zoneId);
    const vpcs = await this.netris.getVpcs();
    const vpc = vpcs.data.find((v) => v.id === ctx.vpc.netrisVpcId);
    if (!vpc) throw new NotFoundException(`Netris VPC ${ctx.vpc.netrisVpcId} not found`);

    const response = await this.netris.createNatRule({
      name: `H-${ctx.deviceId}`,
      site: { id: site.id, name: site.name },
      vpc: { id: vpc.id, name: vpc.name },
      state: 'enabled',
      action: 'DNAT',
      protocol: 'all',
      sourceAddress: '0.0.0.0/0',
      sourcePort: '1-65535',
      destinationAddress: changeCidr(publicAddress, 32),
      destinationPort: '1-65535',
      dnatToIP: changeCidr(privateAddress, 32),
      comment: 'DNAT rule for device assignment',
    });
    const id = response.data?.id;
    if (!id) throw new Error('Failed to create Netris DNAT rule');
    return id;
  }

  private async assignDeviceToVnet(netrisServerId: number, vnetId: number): Promise<void> {
    const [hardwareResponse, vnet] = await Promise.all([
      this.netris.getHardwareById(netrisServerId),
      this.netris.getVnetById(vnetId),
    ]);
    const hardware = hardwareResponse.data[0];
    if (!hardware) throw new Error(`Netris server ${netrisServerId} not found`);
    const { tags: updatedTags, rewrites } = rewriteVnetTags(hardware.tags, vnet.data.name);
    if (rewrites === 0) {
      throw new Error(
        `Cannot assign Netris server ${netrisServerId} to VNET ${vnet.data.name}: ` +
          `no supported interface VNET tags found (${VNET_TAG_PREFIXES.join(', ')})`,
      );
    }
    await this.netris.updateServer(netrisServerId, { ...hardware, tags: updatedTags });
  }

  private async resetDeviceVnet(netrisServerId: number, zoneId: string): Promise<void> {
    const site = await this.vpcService.resolveNetrisSite(zoneId);
    const hardwareResponse = await this.netris.getHardwareById(netrisServerId);
    const hardware = hardwareResponse.data[0];
    if (!hardware) throw new Error(`Netris server ${netrisServerId} not found`);
    const { tags: updatedTags, rewrites } = rewriteVnetTags(hardware.tags, `${site.name}-default-v-net`);
    if (rewrites === 0) {
      throw new Error(
        `Cannot reset Netris server ${netrisServerId} to default VNET for site ${site.name}: ` +
          `no supported interface VNET tags found (${VNET_TAG_PREFIXES.join(', ')})`,
      );
    }
    await this.netris.updateServer(netrisServerId, { ...hardware, tags: updatedTags });
  }

  // In a Hydra OS-managed zone the ufm plugin writes the P_Key; a Netris server cluster here would let the
  // Netris UFM agent write a second one for the same host.
  private async hydraOsManagesInfinibandPartitions(zoneId: string): Promise<boolean> {
    const zone = await this.db.zone.findUnique({ where: { id: zoneId }, select: { infinibandPartitionManager: true } });
    return zone?.infinibandPartitionManager === ZoneInfinibandPartitionManager.BROKKR;
  }

  private async assignServerToNetrisCluster(ctx: AssignContext, netrisServerId: number): Promise<void> {
    const zone = await this.db.zone.findUnique({
      where: { id: ctx.zoneId },
      select: { eastWestNetworkType: true, infinibandPartitionManager: true, uuidSuffix: true },
    });
    if (!zone) throw new Error(`Zone ${ctx.zoneId} not found`);
    if (zone.infinibandPartitionManager === ZoneInfinibandPartitionManager.BROKKR) {
      this.logger.log(
        `Zone ${ctx.zoneId} manages InfiniBand partitions through Hydra OS; not assigning Netris server ${netrisServerId} to a server cluster`,
      );
      return;
    }
    const networkType = (zone.eastWestNetworkType ?? ZoneEastWestNetworkType.ETHERNET).toLowerCase();
    await this.clusterBatcher.submit(
      netrisClusterLockKey(ctx.clusterId),
      { kind: 'add', ctx, netrisServerId, networkType, uuidSuffix: zone.uuidSuffix },
      (changes) => this.applyNetrisClusterChanges(ctx.clusterId, changes),
    );
  }

  private async removeServerFromNetrisCluster(clusterId: string, netrisServerId: number): Promise<void> {
    await this.clusterBatcher.submit(netrisClusterLockKey(clusterId), { kind: 'remove', netrisServerId }, (changes) =>
      this.applyNetrisClusterChanges(clusterId, changes),
    );
  }

  private async withClusterLock(lockKey: string, fn: () => Promise<void>): Promise<void> {
    await this.db.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', lockKey);
        await fn();
      },
      { timeout: NETRIS_CLUSTER_TX_TIMEOUT_MS },
    );
  }

  private async applyNetrisClusterChanges(clusterId: string, changes: NetrisClusterChange[]): Promise<void> {
    const adds = changes.flatMap((change) => (change.kind === 'add' ? [change] : []));
    const [clustersResponse, addContext, storedId] = await Promise.all([
      this.netris.getServerClusters(),
      this.loadNetrisClusterAddContext(adds),
      this.storedNetrisClusterId(clusterId),
    ]);
    const clusters = z.array(ServerClusterSchema).parse(clustersResponse.data);
    // A stored id Netris no longer lists falls through to the name, and the id found replaces it.
    const existing =
      (storedId === null ? undefined : clusters.find((c) => c.id === storedId)) ??
      clusters.find((c) => c.name === clusterId);
    if (existing && existing.id !== storedId) {
      await this.recordNetrisClusterId(clusterId, existing.id);
      this.logger.log(
        `Cluster ${clusterId} maps to Netris server cluster ${existing.id} ("${existing.name ?? ''}")` +
          (storedId === null ? '' : `, replacing stored id ${storedId} that Netris no longer lists`),
      );
    }

    if (!existing) {
      if (!addContext) return;
      const servers = [...addContext.servers.values()];
      await this.netris.createServerCluster({
        name: clusterId,
        admin: addContext.admin,
        site: addContext.site,
        vpc: addContext.vpc,
        srvClusterTemplate: addContext.template,
        servers,
        tags: [],
      });
      const created = await this.confirmNetrisClusterMembership(clusterId, (c) => c.name === clusterId, {
        listed: servers.map((server) => server.id),
        unlisted: [],
      });
      if (!created) throw new Error(`Netris cluster "${clusterId}" was created but Netris does not list it`);
      await this.recordNetrisClusterId(clusterId, created.id);
      this.logger.log(
        `Created Netris server cluster ${created.id} ("${clusterId}") and added servers ${servers.map((server) => server.id).join(', ')}`,
      );
      return;
    }

    let servers = (existing.servers ?? []).map((sv) => ({
      id: sv.id,
      name: sv.name ?? '',
      shared: sv.shared ?? false,
    }));
    const added: number[] = [];
    const removed: number[] = [];
    for (const change of changes) {
      const serverId = change.netrisServerId;
      const listed = servers.some((server) => server.id === serverId);
      if (change.kind === 'remove') {
        if (!listed) continue;
        servers = servers.filter((server) => server.id !== serverId);
        removed.push(serverId);
        continue;
      }
      const payload = addContext?.servers.get(serverId);
      if (listed || !payload) continue;
      servers = [...servers, payload];
      added.push(serverId);
    }
    if (added.length === 0 && removed.length === 0) return;

    await this.netris.updateServerCluster(existing.id, { servers });
    await this.confirmNetrisClusterMembership(clusterId, (c) => c.id === existing.id, {
      listed: added,
      unlisted: removed,
    });
    for (const serverId of added) {
      this.logger.log(`Added Netris server ${serverId} to Netris server cluster ${existing.id} (cluster ${clusterId})`);
    }
    for (const serverId of removed) {
      this.logger.log(
        `Removed Netris server ${serverId} from Netris server cluster ${existing.id} (cluster ${clusterId})`,
      );
    }
  }

  private async loadNetrisClusterAddContext(adds: NetrisClusterAdd[]) {
    const [first] = adds;
    if (!first) return null;
    const { ctx } = first;
    const site = await this.vpcService.resolveNetrisSite(ctx.zoneId);

    const [template, tenantsResponse, hardwareResponses] = await Promise.all([
      this.resolveNetrisClusterTemplate(first),
      this.netris.getTenants(),
      Promise.all(adds.map((add) => this.netris.getHardwareById(add.netrisServerId))),
    ]);

    const admin = tenantsResponse.data.find((t) => t.name === 'Admin');
    if (!admin) throw new Error('Netris "Admin" tenant not found');
    const servers = new Map<number, { id: number; name: string; shared: boolean }>();
    for (const [index, add] of adds.entries()) {
      const hardware = hardwareResponses[index]?.data[0];
      if (!hardware) throw new Error(`Netris server ${add.netrisServerId} not found`);
      servers.set(add.netrisServerId, { id: add.netrisServerId, name: hardware.name, shared: false });
    }
    const { ipv4Gateways, ipv6Gateways } = templateGateways(template);
    return {
      site: { id: site.id, name: site.name },
      admin: { id: admin.id, name: admin.name },
      // Netris refuses an Admin-owned cluster in a tenant's VPC; "Create New" gives it its own Admin-owned VPC.
      vpc: { id: 0, name: 'Create New' },
      template: {
        id: template.id,
        name: template.name,
        ...(ipv4Gateways.length ? { ipv4Gateways } : {}),
        ...(ipv6Gateways.length ? { ipv6Gateways } : {}),
      },
      servers,
    };
  }

  private async resolveNetrisClusterTemplate({ ctx: { zoneId }, networkType, uuidSuffix }: NetrisClusterAdd) {
    const { template } = await resolveByStoredNetrisId(this.db, ZONE_SERVER_CLUSTER_TEMPLATE_MAPPING, {
      key: [zoneId, networkType],
      kind: 'server cluster template',
      owner: `zone ${zoneId} (${networkType})`,
      list: async () =>
        z
          .array(ClusterTemplateSchema)
          .parse((await this.netris.getServerClusterTemplates()).data)
          .map((template) => ({ id: template.id, name: template.name, template })),
      fallbackName: () => `${networkType}-${netrisZoneSuffix(zoneId, uuidSuffix)}`,
      logger: this.logger,
    });
    return template;
  }

  private async storedNetrisClusterId(clusterId: string): Promise<number | null> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(
      'SELECT netris_server_cluster_id AS "netrisServerClusterId" FROM plugin_netris.server_cluster WHERE cluster_id = $1',
      clusterId,
    );
    return z.array(StoredServerClusterSchema).parse(rows)[0]?.netrisServerClusterId ?? null;
  }

  private async recordNetrisClusterId(clusterId: string, netrisServerClusterId: number): Promise<void> {
    await this.db.$executeRawUnsafe(
      'INSERT INTO plugin_netris.server_cluster (cluster_id, netris_server_cluster_id) VALUES ($1, $2) ' +
        'ON CONFLICT (cluster_id) DO UPDATE SET netris_server_cluster_id = EXCLUDED.netris_server_cluster_id, updated_at = now()',
      clusterId,
      netrisServerClusterId,
    );
  }

  private async confirmNetrisClusterMembership(
    clusterId: string,
    isCluster: (cluster: z.infer<typeof ServerClusterSchema>) => boolean,
    expected: { listed: number[]; unlisted: number[] },
  ): Promise<z.infer<typeof ServerClusterSchema> | undefined> {
    const deadline = Date.now() + NETRIS_CLUSTER_CONFIRM_TIMEOUT_MS;
    for (;;) {
      const response = await this.netris.getServerClusters();
      const cluster = z.array(ServerClusterSchema).parse(response.data).find(isCluster);
      const members = new Set((cluster?.servers ?? []).map((server) => server.id));
      const missing = expected.listed.filter((serverId) => !members.has(serverId));
      const lingering = expected.unlisted.filter((serverId) => members.has(serverId));
      if (missing.length === 0 && lingering.length === 0) return cluster;
      if (Date.now() >= deadline) {
        const problems = [
          ...(lingering.length > 0 ? [`lists server ${lingering.join(', ')}`] : []),
          ...(missing.length > 0 ? [`lacks server ${missing.join(', ')}`] : []),
        ];
        throw new Error(
          `Netris cluster "${clusterId}" still ${problems.join(' and ')} ${NETRIS_CLUSTER_CONFIRM_TIMEOUT_MS / 1000}s after the update`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, NETRIS_CLUSTER_CONFIRM_INTERVAL_MS));
    }
  }

  private async globalTagObjectIds(slug: string, objectType: 'INTERFACE' | 'PREFIX'): Promise<string[]> {
    const tag = await this.db.tag.findFirst({
      where: { slug, organizationId: null },
      select: { id: true },
    });
    if (!tag) return [];
    const assignments = await this.db.tagAssignment.findMany({
      where: { tagId: tag.id, objectType },
      select: { objectId: true },
    });
    return assignments.map((a) => a.objectId);
  }

  private async findNorthSouthInterface(deviceId: string): Promise<{ id: string; name: string } | null> {
    const ids = await this.globalTagObjectIds('north-south', 'INTERFACE');
    if (ids.length === 0) return null;
    return this.db.interface.findFirst({
      where: { deviceId, id: { in: ids }, deletedAt: null },
      select: { id: true, name: true },
    });
  }

  // default-host-primary is a global prefix tag, not a prefix role: the pool keeps its primary role.
  private async findDefaultHostPrefix(zoneId: string) {
    const ids = await this.globalTagObjectIds('default-host-primary', 'PREFIX');
    if (ids.length === 0) return null;
    return this.db.prefix.findFirst({
      where: { zoneId, deletedAt: null, id: { in: ids } },
      select: { id: true, organizationId: true },
    });
  }

  // Ordered stably by id so retried assigns walk the prefixes the same way.
  private async findZoneNatPrefixes(zoneId: string): Promise<Array<{ id: string }>> {
    return this.db.prefix.findMany({
      where: { zoneId, deletedAt: null, prefixRole: { slug: 'nat' } },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
  }

  private async findNorthSouthInterfaceIds(deviceId: string): Promise<string[]> {
    const tag = await this.db.tag.findFirst({
      where: { slug: 'north-south', organizationId: null },
      select: { id: true },
    });
    if (!tag) return [];
    const interfaces = await this.db.interface.findMany({
      where: { deviceId, deletedAt: null },
      select: { id: true },
    });
    if (interfaces.length === 0) return [];
    const assignments = await this.db.tagAssignment.findMany({
      where: { tagId: tag.id, objectType: 'INTERFACE', objectId: { in: interfaces.map((i) => i.id) } },
      select: { objectId: true },
    });
    return assignments.map((a) => a.objectId);
  }

  private async loadActiveIpAddress(id: string): Promise<AssignmentIpState> {
    const ip = await this.db.ipAddress.findUnique({
      where: { id },
      select: { id: true, address: true, deletedAt: true },
    });
    if (!ip || ip.deletedAt) {
      throw new Error(`Deployment references missing/deleted IP ${id}; run unassign cleanup before retrying assign`);
    }
    return { id: ip.id, address: ip.address };
  }

  private async releaseIp(ipId: string | undefined): Promise<void> {
    if (!ipId) return;
    await this.db.ipAddress.update({ where: { id: ipId }, data: { deletedAt: new Date(), natInsideId: null } });
  }

  private async clusterIdForDeploymentOrNull(deploymentId: string): Promise<string | null> {
    // Teardown needs the Netris server-cluster name even when the Cluster is soft-deleted; prefer a live one.
    const membership = await this.db.clusterDeployment.findFirst({
      where: { deploymentId },
      orderBy: { cluster: { dateDeleted: { sort: 'asc', nulls: 'first' } } },
      select: { clusterId: true },
    });
    return membership?.clusterId ?? null;
  }

  private async loadCheckpoint(deploymentId: string): Promise<UnassignStep[]> {
    await this.db.$executeRawUnsafe(
      'INSERT INTO plugin_netris.netris_checkpoint (deployment_id) VALUES ($1) ON CONFLICT (deployment_id) DO NOTHING',
      deploymentId,
    );
    const rows = await this.db.$queryRawUnsafe<{ completedSteps: string[] }[]>(
      'SELECT completed_steps AS "completedSteps" FROM plugin_netris.netris_checkpoint WHERE deployment_id = $1',
      deploymentId,
    );
    const steps = rows[0]?.completedSteps ?? [];
    return steps.filter((s): s is UnassignStep => (UNASSIGN_STEPS as readonly string[]).includes(s));
  }

  private async markCheckpoint(deploymentId: string, step: UnassignStep): Promise<void> {
    await this.markCheckpointWithClient(this.db, deploymentId, step);
  }

  private async markCheckpointWithClient(
    client: RawSqlExecutor,
    deploymentId: string,
    step: UnassignStep,
  ): Promise<void> {
    await client.$executeRawUnsafe(
      'UPDATE plugin_netris.netris_checkpoint SET completed_steps = array_append(completed_steps, $2), updated_at = now() WHERE deployment_id = $1',
      deploymentId,
      step,
    );
  }

  private async loadNatRule(deploymentId: string): Promise<{ exists: boolean; natRuleId: number | null }> {
    const rows = await this.db.$queryRawUnsafe<{ netrisNatRuleId: number | null }[]>(
      'SELECT netris_nat_rule_id AS "netrisNatRuleId" FROM plugin_netris.deployment_netris WHERE deployment_id = $1',
      deploymentId,
    );
    if (!rows[0]) return { exists: false, natRuleId: null };
    return { exists: true, natRuleId: rows[0].netrisNatRuleId };
  }

  private async resolveNetrisServerId(deviceId: string): Promise<number> {
    void this.config;
    const rows = await this.db.$queryRawUnsafe<{ netrisServerId: number }[]>(
      'SELECT netris_server_id AS "netrisServerId" FROM plugin_netris.device_server WHERE device_id = $1',
      deviceId,
    );
    const id = rows[0]?.netrisServerId;
    if (id == null) {
      throw new Error(
        `No Netris server mapping for device ${deviceId} in plugin_netris.device_server ` +
          `(population not yet implemented).`,
      );
    }
    return id;
  }
}

function changeCidr(ipAddress: string, newCidr: number): string {
  return `${ipAddress.split('/')[0]}/${newCidr}`;
}

function rewriteVnetTags(tags: string[], value: string): { tags: string[]; rewrites: number } {
  let rewrites = 0;
  const rewrittenTags = tags.map((tag) => {
    const prefix = VNET_TAG_PREFIXES.find((p) => tag.startsWith(p));
    if (!prefix) return tag;
    rewrites += 1;
    return `${prefix}${value}`;
  });
  return { tags: rewrittenTags, rewrites };
}

function templateGateways(template: z.infer<typeof ClusterTemplateSchema>): {
  ipv4Gateways: Array<{ address: string; postfix: string }>;
  ipv6Gateways: Array<{ address: string; postfix: string }>;
} {
  const ipv4Gateways: Array<{ address: string; postfix: string }> = [];
  const ipv6Gateways: Array<{ address: string; postfix: string }> = [];
  for (const vnet of template.vnets ?? []) {
    if (vnet.ipv4Gateway && vnet.postfix) ipv4Gateways.push({ address: vnet.ipv4Gateway, postfix: vnet.postfix });
    if (vnet.ipv6Gateway && vnet.postfix) ipv6Gateways.push({ address: vnet.ipv6Gateway, postfix: vnet.postfix });
  }
  return { ipv4Gateways, ipv6Gateways };
}
