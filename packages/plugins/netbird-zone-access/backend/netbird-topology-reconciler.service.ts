import { getPluginConfigToken } from '@hydrahost/plugin-sdk';
import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { getTelemetryMeter } from '@repo/telemetry';
import { getErrorMessage } from '@repo/utils';

import { LEDGER_KINDS } from '../ledger-kinds';
import {
  type LedgerKind,
  type LedgerRow,
  type NetbirdGroup,
  type NetbirdNetwork,
  type NetbirdNetworkResource,
  type NetbirdPeer,
  type NetbirdPolicyDetail,
  type NetbirdRouter,
  type NetbirdZoneAccessConfig,
  type PlanEntry,
  type PlanResult,
  type ReconcileAllResult,
  type ReconcileKind,
  type ReconcileResult,
  type ReconcileZoneError,
} from '../schemas';
import { ZctrlSetupKeyRepository } from './bridge-setup-key.repository';
import { type BridgeIdentity, HydraOsStateReader, type ZonePrefix, type ZoneRow } from './hydraos-state.reader';
import { JitGrantService } from './jit-grant.service';
import { NetbirdApiClient, type NetbirdNetworkResourceSpec, type NetbirdPolicySpec } from './netbird-api.client';
import { LedgerRepository } from './netbird-ledger.repository';
import { NetbirdLocks } from './netbird-locks';
import { isPlanMode } from './netbird-mode';
import { isJitGroupName, legacyNetworkResourceName, networkResourceName, zoneObjectNames } from './netbird-names';
import {
  droppedPolicyGroups,
  findSharedGroupId,
  findSharedGroupIds,
  ignoreMissing,
  policyMatchesSpec,
  refIds,
  resourceMatchesSpec,
  sameIds,
} from './netbird-utils';
import { NetworkResourceRepository } from './network-resource.repository';
import { planDeps, type PlanIds, planIds, type ReconcileDeps } from './reconcile-plan';

const NETBIRD_CONFIG_TOKEN = getPluginConfigToken('netbird-zone-access');

export const MAX_TEARDOWNS_PER_RUN = 5;

type GrantRevoker = Pick<JitGrantService, 'revokeActiveForZone'>;

interface SharedGroups {
  bridges: string;
  support: string[];
}

interface ActiveZoneGroups {
  ids: Set<string>;
  names: Set<string>;
}

interface ReconcileContext {
  sharedGroups: SharedGroups;
  activeZoneGroups: ActiveZoneGroups;
  groups: NetbirdGroup[];
  networks: NetbirdNetwork[];
  policies: NetbirdPolicyDetail[];
  peers: NetbirdPeer[];
}

type TeardownKind = Exclude<ReconcileKind, 'networkResource'>;

const TEARDOWN_RANK: Record<TeardownKind, number> = {
  bridgeSetupKey: 0,
  policyBridgeHosts: 1,
  policySupport: 2,
  policyHydraAdmins: 3,
  router: 4,
  network: 5,
  zoneGroup: 6,
  bridgeGroup: 7,
  hostsGroup: 8,
};

function isTeardownKind(kind: LedgerKind): kind is TeardownKind {
  return Object.hasOwn(TEARDOWN_RANK, kind);
}

const TEARDOWN_ORDER: readonly TeardownKind[] = LEDGER_KINDS.filter(isTeardownKind).sort(
  (a, b) => TEARDOWN_RANK[a] - TEARDOWN_RANK[b],
);

const RETIRED_POLICY_KINDS = ['policyBridgeHosts', 'policyHydraAdmins'] as const;

const RETIRED_GROUP_KINDS = ['bridgeGroup', 'hostsGroup'] as const;

type RetiredGroupKind = (typeof RETIRED_GROUP_KINDS)[number];

type RetiredKind = (typeof RETIRED_POLICY_KINDS)[number] | RetiredGroupKind;

interface ZoneKinds {
  createdKinds: ReconcileKind[];
  updatedKinds: ReconcileKind[];
  deletedKinds: ReconcileKind[];
}

function firstPerCidr(prefixes: ZonePrefix[]): ZonePrefix[] {
  const byCidr = new Map<string, ZonePrefix>();
  for (const prefix of prefixes) {
    if (!byCidr.has(prefix.cidr)) byCidr.set(prefix.cidr, prefix);
  }
  return [...byCidr.values()];
}

// Must match ACTIVE_ZONE_SQL of the state reader.
function isActiveZone(zone: ZoneRow): boolean {
  return zone.deletedAt === null && zone.approvalState === 'APPROVED';
}

function markUpdated(kinds: ZoneKinds, kind: ReconcileKind): void {
  if (kinds.createdKinds.includes(kind) || kinds.updatedKinds.includes(kind)) return;
  kinds.updatedKinds.push(kind);
}

function rememberGroup(ctx: ReconcileContext, group: NetbirdGroup): void {
  ctx.groups = ctx.groups.some((g) => g.id === group.id)
    ? ctx.groups.map((g) => (g.id === group.id ? group : g))
    : [...ctx.groups, group];
}

function holdsPeers(group: NetbirdGroup, peerIds: string[]): boolean {
  const members = new Set(refIds(group.peers));
  return peerIds.every((id) => members.has(id));
}

function activeZoneGroupsOf(zones: ZoneRow[], zoneGroupRows: LedgerRow[]): ActiveZoneGroups {
  const ledgered = new Map(zoneGroupRows.map((row) => [row.zoneId, row.externalId]));
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const zone of zones) {
    const externalId = ledgered.get(zone.id);
    if (externalId === undefined) names.add(zoneObjectNames(zone).zoneGroup);
    else ids.add(externalId);
  }
  return { ids, names };
}

function holdsZctrlPeers(group: NetbirdGroup, ctx: ReconcileContext, zoneGroupId: string): boolean {
  if (isJitGroupName(group.name)) return true;
  if (group.id === zoneGroupId) return false;
  return ctx.activeZoneGroups.ids.has(group.id) || ctx.activeZoneGroups.names.has(group.name);
}

interface HeldZctrlPeer {
  id: string;
  ip: string;
  holders: NetbirdGroup[];
}

interface ZctrlPeerMatch {
  inServicePeerIds: string[];
  maintenancePeerIds: string[];
  held: HeldZctrlPeer[];
  unmatched: BridgeIdentity[];
}

function matchZctrlPeers(identities: BridgeIdentity[], ctx: ReconcileContext, zoneGroupId: string): ZctrlPeerMatch {
  const ips = new Set(identities.flatMap((identity) => (identity.netbirdIp === null ? [] : [identity.netbirdIp])));
  const holders = ctx.groups
    .filter((g) => holdsZctrlPeers(g, ctx, zoneGroupId))
    .map((group) => ({ group, members: new Set(refIds(group.peers)) }));
  const maintenanceIps = new Set(
    identities.flatMap((identity) =>
      identity.inMaintenance && identity.netbirdIp !== null ? [identity.netbirdIp] : [],
    ),
  );
  const inServicePeerIds = new Set<string>();
  const maintenancePeerIds = new Set<string>();
  const matchedIps = new Set<string>();
  const held: HeldZctrlPeer[] = [];
  for (const peer of ctx.peers) {
    if (peer.ip === undefined || !ips.has(peer.ip)) continue;
    matchedIps.add(peer.ip);
    const holding = holders.filter(({ members }) => members.has(peer.id)).map(({ group }) => group);
    if (holding.length === 0) (maintenanceIps.has(peer.ip) ? maintenancePeerIds : inServicePeerIds).add(peer.id);
    else held.push({ id: peer.id, ip: peer.ip, holders: holding });
  }
  const unmatched = identities.filter((identity) => identity.netbirdIp !== null && !matchedIps.has(identity.netbirdIp));
  return {
    inServicePeerIds: [...inServicePeerIds].sort(),
    maintenancePeerIds: [...maintenancePeerIds].sort(),
    held,
    unmatched,
  };
}

function describePlanEntry({ op, target, name, id }: PlanEntry): string {
  return [op, target, name ?? id].filter((part) => part !== undefined).join(' ');
}

function describeHeldPeer({ id, ip, holders }: HeldZctrlPeer): string {
  return `${id} (${ip}) in ${holders.map((group) => `${group.name} [${group.id}]`).join(', ')}`;
}

function findAdoptableResource(
  live: NetbirdNetworkResource[],
  claimedIds: Set<string>,
  desiredAddresses: Set<string>,
  wanted: { address: string; name: string; legacyName: string },
): NetbirdNetworkResource | undefined {
  const free = live.filter((r) => !claimedIds.has(r.id));
  const movable = free.filter((r) => !desiredAddresses.has(r.address));
  return (
    free.find((r) => r.address === wanted.address) ??
    movable.find((r) => r.name === wanted.name) ??
    movable.find((r) => r.name === wanted.legacyName)
  );
}

@Injectable()
export class TopologyReconcilerService {
  private readonly logger = new Logger(TopologyReconcilerService.name);

  private readonly meter = getTelemetryMeter('brokkr-hub');
  private readonly zonesReconciled = this.meter.createCounter('brokkr.netbird.reconcile_zone', {
    description: 'NetBird zone reconcile passes, labelled by outcome',
  });
  private readonly zonesTornDown = this.meter.createCounter('brokkr.netbird.teardown_deleted_zone', {
    description: 'NetBird teardowns of zones that are not active by the reconcile of every zone, labelled by outcome',
  });

  constructor(
    private readonly netbird: NetbirdApiClient,
    private readonly state: HydraOsStateReader,
    private readonly ledger: LedgerRepository,
    private readonly networkResources: NetworkResourceRepository,
    @Inject(NETBIRD_CONFIG_TOKEN) private readonly config: NetbirdZoneAccessConfig,
    @Inject(JitGrantService) private readonly grants: GrantRevoker,
    @Inject(ZctrlSetupKeyRepository)
    private readonly zctrlSetupKeys: Pick<ZctrlSetupKeyRepository, 'listByZone' | 'listZoneIds' | 'delete'>,
    @Inject(NetbirdLocks) private readonly locks: Pick<NetbirdLocks, 'withZone' | 'withGroup'>,
  ) {}

  async listLedger(zoneId: string): Promise<LedgerRow[]> {
    const zone = await this.requireZone(zoneId);
    return this.ledger.listAll(zone.id);
  }

  private get live(): ReconcileDeps {
    return {
      netbird: this.netbird,
      ledger: this.ledger,
      networkResources: this.networkResources,
      zctrlSetupKeys: this.zctrlSetupKeys,
    };
  }

  private get planning(): boolean {
    return isPlanMode(this.config);
  }

  private async inMode(
    compute: (deps: ReconcileDeps) => Promise<ReconcileResult>,
    ids: PlanIds = planIds(),
  ): Promise<ReconcileResult> {
    if (!this.planning) return compute(this.live);
    const plan: PlanEntry[] = [];
    const result = await compute(planDeps(this.live, plan, ids));
    if (plan.length > 0) {
      this.logger.log(
        `Plan mode: sent none of the ${plan.length} NetBird writes of zone ${result.zoneId}: ` +
          plan.map(describePlanEntry).join(', '),
      );
    }
    return { ...result, plan };
  }

  async reconcileZone(zoneId: string): Promise<ReconcileResult> {
    return this.locks.withZone(zoneId, async () => {
      const zone = await this.requireZone(zoneId);
      return this.inMode((deps) =>
        isActiveZone(zone) ? this.converge(zone, deps) : this.teardownInactiveZone(zone.id, deps),
      );
    });
  }

  async planZone(zoneId: string): Promise<PlanResult> {
    const zone = await this.requireZone(zoneId);
    const plan: PlanEntry[] = [];
    const deps = planDeps(this.live, plan);
    const result = isActiveZone(zone) ? await this.converge(zone, deps) : await this.teardownWith(zone.id, deps);
    return { ...result, plan };
  }

  private async requireZone(zoneId: string): Promise<ZoneRow> {
    const zone = await this.state.getZoneByIdWithDeleted(zoneId);
    if (!zone) throw new NotFoundException('Zone not found');
    return zone;
  }

  private async converge(zone: ZoneRow, deps: ReconcileDeps, context?: ReconcileContext): Promise<ReconcileResult> {
    const zoneId = zone.id;
    const kinds: ZoneKinds = { createdKinds: [], updatedKinds: [], deletedKinds: [] };
    const ctx = context ?? (await this.buildContext(await this.state.getActiveZones()));
    const names = zoneObjectNames(zone);

    const zoneGroupId = await this.ensureZoneGroup(zoneId, names.zoneGroup, kinds, ctx, deps);
    const identities = await this.state.getZoneZctrlIdentities(zoneId);
    const unaddressed = identities
      .filter((identity) => identity.netbirdIp === null)
      .map((identity) => identity.instanceId);
    if (unaddressed.length > 0) {
      this.logger.warn(
        `Matched no peer for the zone controllers of zone ${zoneId} that have no wt0 address on record: ${unaddressed.join(', ')}`,
      );
    }
    const { inServicePeerIds, maintenancePeerIds, held, unmatched } = matchZctrlPeers(identities, ctx, zoneGroupId);
    // The zone group routes, so it must keep a peer: with none in service, the ones in maintenance stay.
    const routingPeerIds = inServicePeerIds.length > 0 ? inServicePeerIds : maintenancePeerIds;
    const drainedPeerIds = inServicePeerIds.length > 0 ? maintenancePeerIds : [];
    if (unmatched.length > 0) {
      this.logger.warn(
        `Matched no NetBird peer for the wt0 address of the zone controllers of zone ${zoneId}: ` +
          unmatched.map((identity) => `${identity.instanceId} (${identity.netbirdIp})`).join(', '),
      );
    }
    if (held.length > 0) {
      this.logger.warn(
        `Skipped the zone controller peers of zone ${zoneId} that the group of another active zone or a JIT group holds: ` +
          held.map(describeHeldPeer).join('; '),
      );
    }
    if (drainedPeerIds.length > 0) {
      this.logger.warn(
        `Zone ${zoneId}: zone controller peers in maintenance are kept out of the zone group: ${drainedPeerIds.join(', ')}`,
      );
    }
    if (await this.convergeGroup(zoneGroupId, routingPeerIds, ctx, deps, names.zoneGroup, drainedPeerIds)) {
      markUpdated(kinds, 'zoneGroup');
    }
    const bridgePeerIds = [...inServicePeerIds, ...maintenancePeerIds];
    if (await this.convergeGroup(ctx.sharedGroups.bridges, bridgePeerIds, ctx, deps)) {
      markUpdated(kinds, 'bridgeGroup');
    }
    const legacyGroups = await this.ledgeredLegacyGroups(zoneId, deps);
    const keptGroupIds = new Set([zoneGroupId, ctx.sharedGroups.bridges, ...ctx.sharedGroups.support]);
    const retiredGroupIds = new Set([...legacyGroups.values()].filter((id) => !keptGroupIds.has(id)));
    const retiredZctrlGroupId = [...retiredGroupIds].find((id) => id === legacyGroups.get('bridgeGroup'));

    const networkId = await this.ensureNetwork(zoneId, names.network, kinds, ctx, deps);
    await this.ensureRouter(zoneId, networkId, zoneGroupId, retiredZctrlGroupId, kinds, deps);

    const desiredPrefixes = firstPerCidr([
      ...(await this.state.getZoneManagementPrefixes(zoneId)),
      ...(zone.networkType === 'VPC' ? await this.state.getZoneVpcSubnets(zoneId) : []),
    ]);
    const accessGroups = (live: NetbirdNetworkResource) => {
      const kept = refIds(live.groups).filter((id) => !retiredGroupIds.has(id));
      return kept.includes(zoneGroupId) ? kept : [...kept, zoneGroupId];
    };
    const desiredAddresses = new Set(desiredPrefixes.map((p) => p.cidr));
    const ledgeredResources = await deps.networkResources.listByZone(zoneId);
    const liveResources = await deps.netbird.listNetworkResources(networkId);
    const liveById = new Map(liveResources.map((r) => [r.id, r]));
    const rowByAddress = new Map(ledgeredResources.map((r) => [r.address, r]));
    const claimedIds = new Set(ledgeredResources.map((r) => r.externalId));
    let created = false;
    let adopted = false;
    let healed = false;
    for (const { cidr, label } of desiredPrefixes) {
      const name = networkResourceName(zone, label, cidr);
      const row = rowByAddress.get(cidr);
      let live = row ? liveById.get(row.externalId) : undefined;
      if (!live) {
        live = findAdoptableResource(liveResources, claimedIds, desiredAddresses, {
          address: cidr,
          name,
          legacyName: legacyNetworkResourceName(zone, label),
        });
        if (live) {
          await deps.networkResources.upsert(zoneId, cidr, live.id);
          claimedIds.add(live.id);
          adopted = true;
        }
      }
      if (!live) {
        const resource = await deps.netbird.createNetworkResource(networkId, name, cidr, [zoneGroupId]);
        await deps.networkResources.upsert(zoneId, cidr, resource.id);
        claimedIds.add(resource.id);
        created = true;
        continue;
      }
      const spec: NetbirdNetworkResourceSpec = {
        name,
        description: live.description ?? undefined,
        address: cidr,
        enabled: true,
        groups: accessGroups(live),
      };
      if (resourceMatchesSpec(live, spec)) continue;
      await deps.netbird.updateNetworkResource(networkId, live.id, spec);
      healed = true;
    }
    if (created) kinds.createdKinds.push('networkResource');
    if (adopted || healed) kinds.updatedKinds.push('networkResource');
    const staleResources = ledgeredResources.filter((r) => !desiredAddresses.has(r.address));
    if (staleResources.length > 0) {
      for (const resource of staleResources) {
        await ignoreMissing(deps.netbird.deleteNetworkResource(networkId, resource.externalId));
        await deps.networkResources.delete(zoneId, resource.address);
      }
      kinds.deletedKinds.push('networkResource');
    }

    await this.ensureSupportPolicy(zoneId, kinds, ctx, deps, {
      name: names.policySupport,
      enabled: true,
      rules: [
        {
          name: 'support',
          enabled: true,
          action: 'accept',
          bidirectional: true,
          protocol: 'all',
          sources: [...ctx.sharedGroups.support],
          destinations: [zoneGroupId],
        },
      ],
    });

    await this.retireLegacyObjects(zoneId, legacyGroups, keptGroupIds, kinds, deps);

    return { zoneId, ...kinds, tornDown: false };
  }

  private async ensureZoneGroup(
    zoneId: string,
    name: string,
    kinds: ZoneKinds,
    ctx: ReconcileContext,
    deps: ReconcileDeps,
  ): Promise<string> {
    const existing = await deps.ledger.get(zoneId, 'zoneGroup');
    if (existing) return existing.externalId;
    const orphan = ctx.groups.find((g) => g.name === name);
    if (orphan) {
      await deps.ledger.upsert(zoneId, 'zoneGroup', orphan.id);
      kinds.updatedKinds.push('zoneGroup');
      return orphan.id;
    }
    const group = await deps.netbird.createGroup(name);
    await deps.ledger.upsert(zoneId, 'zoneGroup', group.id);
    rememberGroup(ctx, group);
    kinds.createdKinds.push('zoneGroup');
    return group.id;
  }

  private async convergeGroup(
    groupId: string,
    peerIds: string[],
    ctx: ReconcileContext,
    deps: ReconcileDeps,
    name?: string,
    removePeerIds: string[] = [],
  ): Promise<boolean> {
    const converged = (group: NetbirdGroup) =>
      (name === undefined || group.name === name) &&
      holdsPeers(group, peerIds) &&
      !refIds(group.peers).some((id) => removePeerIds.includes(id));
    const listed = ctx.groups.find((g) => g.id === groupId);
    if (!listed || converged(listed)) return false;
    return this.locks.withGroup(groupId, async () => {
      const fresh = await deps.netbird.getGroup(groupId);
      if (converged(fresh)) {
        rememberGroup(ctx, fresh);
        return false;
      }
      const target = {
        ...fresh,
        name: name ?? fresh.name,
        peers: [...new Set([...refIds(fresh.peers), ...peerIds])].filter((id) => !removePeerIds.includes(id)).sort(),
      };
      await deps.netbird.updateGroup(fresh, target.name, target.peers);
      rememberGroup(ctx, target);
      return true;
    });
  }

  private async ensureNetwork(
    zoneId: string,
    name: string,
    kinds: ZoneKinds,
    ctx: ReconcileContext,
    deps: ReconcileDeps,
  ): Promise<string> {
    const existing = await deps.ledger.get(zoneId, 'network');
    if (existing) {
      const live = ctx.networks.find((n) => n.id === existing.externalId);
      if (live && live.name !== name) {
        await deps.netbird.updateNetwork(existing.externalId, name);
        kinds.updatedKinds.push('network');
      }
      return existing.externalId;
    }
    const orphan = ctx.networks.find((n) => n.name === name);
    if (orphan) {
      await deps.ledger.upsert(zoneId, 'network', orphan.id);
      kinds.updatedKinds.push('network');
      return orphan.id;
    }
    const network = await deps.netbird.createNetwork(name);
    await deps.ledger.upsert(zoneId, 'network', network.id);
    kinds.createdKinds.push('network');
    return network.id;
  }

  private async ensureRouter(
    zoneId: string,
    networkId: string,
    zoneGroupId: string,
    retiredZctrlGroupId: string | undefined,
    kinds: ZoneKinds,
    deps: ReconcileDeps,
  ): Promise<void> {
    const existing = await deps.ledger.get(zoneId, 'router');
    const routers = await deps.netbird.listRouters(networkId);
    const masqueradeDiffers = (router: NetbirdRouter): boolean =>
      (router.masquerade ?? true) !== this.config.routerMasquerade;
    const updateRouter = async (router: NetbirdRouter): Promise<void> => {
      await deps.netbird.updateRouter(networkId, router.id, zoneGroupId);
      if (deps.netbird === this.netbird && masqueradeDiffers(router)) {
        this.logger.log(`Set masquerade of router ${router.id} of zone ${zoneId} to ${this.config.routerMasquerade}`);
      }
    };
    if (existing) {
      const live = routers.find((r) => r.id === existing.externalId);
      if (live && (!sameIds(live.peer_groups, [zoneGroupId]) || masqueradeDiffers(live))) {
        await updateRouter(live);
        kinds.updatedKinds.push('router');
      }
      return;
    }
    const onZoneGroup = routers.find((r) => sameIds(r.peer_groups, [zoneGroupId]));
    const onLegacyGroup =
      retiredZctrlGroupId === undefined
        ? undefined
        : routers.find((r) => sameIds(r.peer_groups, [retiredZctrlGroupId]));
    if (onZoneGroup) {
      await deps.ledger.upsert(zoneId, 'router', onZoneGroup.id);
      if (masqueradeDiffers(onZoneGroup)) await updateRouter(onZoneGroup);
      kinds.updatedKinds.push('router');
    } else if (onLegacyGroup) {
      await updateRouter(onLegacyGroup);
      await deps.ledger.upsert(zoneId, 'router', onLegacyGroup.id);
      kinds.updatedKinds.push('router');
    } else {
      const router = await deps.netbird.createRouter(networkId, zoneGroupId);
      await deps.ledger.upsert(zoneId, 'router', router.id);
      kinds.createdKinds.push('router');
    }
  }

  private async ensureSupportPolicy(
    zoneId: string,
    kinds: ZoneKinds,
    ctx: ReconcileContext,
    deps: ReconcileDeps,
    spec: NetbirdPolicySpec,
  ): Promise<void> {
    const existing = await deps.ledger.get(zoneId, 'policySupport');
    if (!existing) {
      const orphan = ctx.policies.find((p) => p.name === spec.name);
      if (!orphan) {
        const policy = await deps.netbird.createPolicy(spec);
        await deps.ledger.upsert(zoneId, 'policySupport', policy.id);
        kinds.createdKinds.push('policySupport');
        await this.verifySavedPolicy(policy.id, spec, deps);
        return;
      }
      await deps.ledger.upsert(zoneId, 'policySupport', orphan.id);
      kinds.updatedKinds.push('policySupport');
      if (!policyMatchesSpec(orphan, spec)) {
        await deps.netbird.updatePolicy(orphan.id, spec);
        await this.verifySavedPolicy(orphan.id, spec, deps);
      }
      return;
    }
    const live = ctx.policies.find((p) => p.id === existing.externalId);
    if (live && !policyMatchesSpec(live, spec)) {
      await deps.netbird.updatePolicy(existing.externalId, spec);
      kinds.updatedKinds.push('policySupport');
      await this.verifySavedPolicy(existing.externalId, spec, deps);
    }
  }

  private async verifySavedPolicy(policyId: string, spec: NetbirdPolicySpec, deps: ReconcileDeps): Promise<void> {
    const dropped = droppedPolicyGroups(await deps.netbird.getPolicy(policyId), spec);
    if (dropped.length > 0) {
      throw new Error(
        `NetBird saved policy ${spec.name} (${policyId}) without the groups ${dropped.join(', ')}, which it does not have`,
      );
    }
  }

  private async ledgeredLegacyGroups(zoneId: string, deps: ReconcileDeps): Promise<Map<RetiredGroupKind, string>> {
    const groups = new Map<RetiredGroupKind, string>();
    for (const kind of RETIRED_GROUP_KINDS) {
      const row = await deps.ledger.get(zoneId, kind);
      if (row) groups.set(kind, row.externalId);
    }
    return groups;
  }

  private async retireLegacyObjects(
    zoneId: string,
    legacyGroups: Map<RetiredGroupKind, string>,
    keptGroupIds: Set<string>,
    kinds: ZoneKinds,
    deps: ReconcileDeps,
  ): Promise<void> {
    for (const kind of RETIRED_POLICY_KINDS) {
      const row = await deps.ledger.get(zoneId, kind);
      if (row) await this.retire(zoneId, kind, kinds, deps, () => deps.netbird.deletePolicy(row.externalId));
    }
    for (const [kind, externalId] of legacyGroups) {
      if (keptGroupIds.has(externalId)) {
        await deps.ledger.delete(zoneId, kind);
        this.logger.warn(`Dropped the ${kind} ledger row of zone ${zoneId}: group ${externalId} is still in use`);
        continue;
      }
      await this.retire(zoneId, kind, kinds, deps, () => deps.netbird.deleteGroup(externalId));
    }
  }

  private async retire(
    zoneId: string,
    kind: RetiredKind,
    kinds: ZoneKinds,
    deps: ReconcileDeps,
    deletion: () => Promise<void>,
  ): Promise<void> {
    try {
      await ignoreMissing(deletion());
      await deps.ledger.delete(zoneId, kind);
      kinds.deletedKinds.push(kind);
    } catch (error) {
      this.logger.warn(`Failed to retire NetBird ${kind} for zone ${zoneId}: ${getErrorMessage(error)}`);
    }
  }

  async teardownZone(zoneId: string): Promise<ReconcileResult> {
    return this.locks.withZone(zoneId, () => this.inMode((deps) => this.teardownWith(zoneId, deps)));
  }

  private async teardownWith(zoneId: string, deps: ReconcileDeps): Promise<ReconcileResult> {
    const deletedKinds: ReconcileKind[] = [];
    const networkId = (await deps.ledger.get(zoneId, 'network'))?.externalId ?? null;

    for (const kind of TEARDOWN_ORDER) {
      if (kind === 'bridgeSetupKey' && (await this.teardownZctrlSetupKeys(zoneId, deps))) {
        deletedKinds.push(kind);
      }
      if (kind === 'router' && (await this.teardownNetworkResources(zoneId, networkId, deps))) {
        deletedKinds.push('networkResource');
      }
      const row = await deps.ledger.get(zoneId, kind);
      if (!row) continue;
      try {
        await this.deleteObject(zoneId, kind, row.externalId, networkId, deps);
        await deps.ledger.delete(zoneId, kind);
        if (!deletedKinds.includes(kind)) deletedKinds.push(kind);
      } catch (error) {
        this.logger.warn(`Failed to tear down NetBird ${kind} for zone ${zoneId}: ${getErrorMessage(error)}`);
      }
    }

    return { zoneId, createdKinds: [], updatedKinds: [], deletedKinds, tornDown: true };
  }

  private async teardownZctrlSetupKeys(zoneId: string, deps: ReconcileDeps): Promise<boolean> {
    let removed = false;
    for (const key of await deps.zctrlSetupKeys.listByZone(zoneId)) {
      try {
        await ignoreMissing(deps.netbird.deleteSetupKey(key.externalId));
        await deps.zctrlSetupKeys.delete(key.externalId);
        removed = true;
      } catch (error) {
        this.logger.warn(
          `Failed to tear down NetBird setup key ${key.externalId} of zone controller ${key.bridgeId} in zone ${zoneId}: ${getErrorMessage(error)}`,
        );
      }
    }
    return removed;
  }

  private async teardownNetworkResources(
    zoneId: string,
    networkId: string | null,
    deps: ReconcileDeps,
  ): Promise<boolean> {
    const resources = await deps.networkResources.listByZone(zoneId);
    if (resources.length > 0 && !networkId) {
      this.logger.warn(
        `Dropped the network resource rows of zone ${zoneId} with no delete: the network row is gone, and a network delete takes its resources`,
      );
    }
    let removed = false;
    for (const resource of resources) {
      try {
        if (networkId) await ignoreMissing(deps.netbird.deleteNetworkResource(networkId, resource.externalId));
        await deps.networkResources.delete(zoneId, resource.address);
        removed = true;
      } catch (error) {
        this.logger.warn(
          `Failed to tear down NetBird network resource ${resource.address} for zone ${zoneId}: ${getErrorMessage(error)}`,
        );
      }
    }
    return removed;
  }

  async reconcileAll(): Promise<ReconcileAllResult> {
    const results: ReconcileResult[] = [];
    const errors: ReconcileZoneError[] = [];
    const zones = await this.state.getActiveZones();
    const context = await this.buildContext(zones);
    const ids = planIds();
    for (const zone of zones) {
      try {
        results.push(
          await this.locks.withZone(zone.id, () => this.inMode((deps) => this.converge(zone, deps, context), ids)),
        );
        this.zonesReconciled.add(1, { status: 'success' });
      } catch (error) {
        this.zonesReconciled.add(1, { status: 'failure' });
        errors.push({ zoneId: zone.id, message: getErrorMessage(error) });
        this.logger.error(`Failed to reconcile zone ${zone.id}: ${getErrorMessage(error)}`);
      }
    }

    const { inactive, unknownZoneIds } = await this.ledgeredZonesToSweep();
    for (const zoneId of unknownZoneIds) {
      this.logger.warn(`Skipped the NetBird teardown of zone ${zoneId}: the ledger holds rows for it and no Zone row`);
    }
    const deferredZoneIds: string[] = [];
    const stuckZoneIds: string[] = [];
    let slotsTaken = 0;
    for (const zone of inactive) {
      if (slotsTaken >= MAX_TEARDOWNS_PER_RUN) {
        deferredZoneIds.push(zone.id);
        continue;
      }
      try {
        const result = await this.locks.withZone(zone.id, async () => {
          if (await this.state.getZoneById(zone.id)) return null;
          return this.inMode((deps) => this.teardownInactiveZone(zone.id, deps), ids);
        });
        if (!result) {
          this.logger.log(`Skipped the NetBird teardown of zone ${zone.id}: it became active during the pass`);
          continue;
        }
        results.push(result);
        if (result.deletedKinds.length === 0) {
          stuckZoneIds.push(zone.id);
          this.zonesTornDown.add(1, { status: 'stuck' });
          continue;
        }
        slotsTaken += 1;
        this.zonesTornDown.add(1, { status: 'success' });
      } catch (error) {
        slotsTaken += 1;
        this.zonesTornDown.add(1, { status: 'failure' });
        errors.push({ zoneId: zone.id, message: getErrorMessage(error) });
        this.logger.error(`Failed to tear down zone ${zone.id}: ${getErrorMessage(error)}`);
      }
    }
    if (stuckZoneIds.length > 0) {
      this.logger.warn(
        `The NetBird teardown removed no ledger row of ${stuckZoneIds.length} zones that are not active, ` +
          `which take no slot of the cap: ${stuckZoneIds.join(', ')}`,
      );
    }
    if (deferredZoneIds.length > 0) {
      this.logger.warn(
        `Stopped the NetBird teardown at ${MAX_TEARDOWNS_PER_RUN} zones that are not active; ` +
          `the next run takes the other ${deferredZoneIds.length}: ${deferredZoneIds.join(', ')}`,
      );
    }

    return { mode: this.config.mode, results, errors, deferredZoneIds, stuckZoneIds, unknownZoneIds };
  }

  private async ledgeredZonesToSweep(): Promise<{ inactive: ZoneRow[]; unknownZoneIds: string[] }> {
    const [ledgered, keyed] = await Promise.all([
      this.ledger.listZoneIds(TEARDOWN_ORDER),
      this.zctrlSetupKeys.listZoneIds(),
    ]);
    const zoneIds = [...new Set([...ledgered, ...keyed])].sort();
    const zones = await this.state.getZonesByIdWithDeleted(zoneIds);
    const known = new Set(zones.map((zone) => zone.id));
    return {
      inactive: zones.filter((zone) => !isActiveZone(zone)),
      unknownZoneIds: zoneIds.filter((zoneId) => !known.has(zoneId)),
    };
  }

  private async teardownInactiveZone(zoneId: string, deps: ReconcileDeps): Promise<ReconcileResult> {
    if (this.planning) {
      this.logger.log(`Plan mode: kept the active grants of zone ${zoneId}, which is not active`);
    } else {
      try {
        await this.grants.revokeActiveForZone(zoneId);
      } catch (error) {
        this.logger.error(`Failed to revoke the grants of zone ${zoneId}: ${getErrorMessage(error)}`);
      }
    }
    return this.teardownWith(zoneId, deps);
  }

  private async buildContext(activeZones: ZoneRow[]): Promise<ReconcileContext> {
    const [groups, networks, policies, peers, zoneGroupRows] = await Promise.all([
      this.netbird.listGroups(),
      this.netbird.listNetworks(),
      this.netbird.listPolicies(),
      this.netbird.listPeers(),
      this.ledger.listByKind('zoneGroup'),
    ]);
    const bridges = findSharedGroupId(groups, this.config.sharedGroupBridges);
    const support = findSharedGroupIds(groups, this.config.sharedGroupSupport);
    if (support.missing.length > 0) {
      this.logger.warn(`Shared NetBird support groups not found, skipped: ${support.missing.join(', ')}`);
    }
    return {
      sharedGroups: { bridges, support: support.ids },
      activeZoneGroups: activeZoneGroupsOf(activeZones, zoneGroupRows),
      groups,
      networks,
      policies,
      peers,
    };
  }

  private async deleteObject(
    zoneId: string,
    kind: TeardownKind,
    externalId: string,
    networkId: string | null,
    deps: ReconcileDeps,
  ): Promise<void> {
    switch (kind) {
      case 'bridgeSetupKey':
        await ignoreMissing(deps.netbird.deleteSetupKey(externalId));
        return;
      case 'policyBridgeHosts':
      case 'policySupport':
      case 'policyHydraAdmins':
        await ignoreMissing(deps.netbird.deletePolicy(externalId));
        return;
      case 'router':
        if (!networkId) {
          this.logger.warn(
            `Dropped the router row ${externalId} of zone ${zoneId} with no delete: the network row is gone, and a network delete takes its routers`,
          );
          return;
        }
        await ignoreMissing(deps.netbird.deleteRouter(networkId, externalId));
        return;
      case 'network':
        await ignoreMissing(deps.netbird.deleteNetwork(externalId));
        return;
      case 'zoneGroup':
      case 'bridgeGroup':
      case 'hostsGroup':
        await ignoreMissing(deps.netbird.deleteGroup(externalId));
        return;
      default: {
        const unhandled: never = kind;
        throw new Error(`deleteObject: unhandled LedgerKind '${String(unhandled)}'`);
      }
    }
  }
}
