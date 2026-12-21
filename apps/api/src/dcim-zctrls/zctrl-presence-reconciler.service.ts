import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';

import { Inject, Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DEVICE_NAME_PREFIXES } from '@repo/api-client';
import { DeviceRole, DeviceStatus, InterfaceType, Prisma } from '@repo/database';
import { formatMacAddress } from '@repo/database/extensions/mac-address';
import { assignInternalName, describeReleasedSlots, releasePrimaryIpSlots } from '@repo/device-domain';
import { ZoneControllerPresenceHashSchema } from '@repo/hub-zctrl-protocol';
import { ipamGatewayLockKey, ipamScopeLockKey } from '@repo/ipam';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { ipInCidr } from '@repo/utils';
import { parseZctrlHostname, uuidSuffix } from '@repo/zctrl-agent-protocol';
import Redis from 'ioredis';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { ensureIpAddress } from 'src/common/ipam/ensure-ip-address';
import { clearStaleNatMappings, ensureNatMapping } from 'src/common/ipam/ensure-nat-mapping';
import { OVERLAY_IFACE_NAME, OVERLAY_VRF_NAME } from 'src/common/netbird-overlay';
import { REDIS_CLIENT, scanKeys } from 'src/common/redis';
import { REDIS_KEYS } from 'src/common/redis/redis-keys';
import { isValidInterfaceName } from 'src/dcim/interface/interface.record';
import { EventLogService } from 'src/event-log/event-log.service';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { uuidv5 } from 'src/zctrl/device-record/placeholder-id';
import { z } from 'zod';
import { ZctrlPresenceInterfaceSchema } from './zctrl-presence.schema';

const ZCTRL_DEVICE_NAMESPACE = 'b1d6e0c2-7a3f-5e64-9c18-2f4a6b8d0e11';

const zctrlDeviceId = (zoneId: string, instanceId: string): string =>
  uuidv5(`${zoneId}:${instanceId}`, ZCTRL_DEVICE_NAMESPACE);

// The device a presence instance attaches to, and the name a first-time create would give it.
// stable=false marks a transient conflict: the tick writes nothing and the next one resolves again.
interface ResolvedZctrl {
  deviceId: string;
  name: string;
  stable: boolean;
  // An operator-created row: its netplan inputs live in interface rows that presence never reports in full.
  operatorDevice: boolean;
}

// NULL marks an operator row (netplan reads it as 0) and survives a fold; otherwise the numerically lower wins.
const foldRoutingPriority = (a: number | null, b: number | null): number | null =>
  a === null || b === null ? null : Math.min(a, b);

// A single assigned IP: the host address to persist (ip/prefixlen) plus the connected network CIDR it sits in (for Prefix find/create), or null when the presence entry carried no mask.
interface LiveIp {
  address: string;
  subnet: string | null;
}

// One NIC coalesced from the presence entries: stable identity (MAC when usable, else name) plus its unique assigned IPs.
interface LiveNic {
  name: string;
  /** Lowercased MAC, or null for NICs without a usable one (overlay/tunnel, e.g. wt0). */
  mac: string | null;
  /** Seen only through a vlan/bond: keeps the row holding its MAC alive, never names, renames or creates one. */
  anchor: boolean;
  ips: LiveIp[];
}

interface LiveGateway {
  subnet: string;
  gatewayIp: string;
}

interface PrefixPointerRow {
  id: string;
  vrrpVipId: string | null;
  vrfId: string | null;
}

interface InterfaceSyncResult {
  cacheable: boolean;
  // absent when teardown was skipped: the deferred set carries over to the next clean tick
  missedNow?: Set<string>;
}

// Canonicalize a stored MAC via the shared formatMacAddress for comparison against live MACs (already normalized by usableMac) — legacy DB rows may hold hyphen/uppercase forms.
const normalizeDbMac = (mac: string | null): string | null => (mac == null ? null : formatMacAddress(mac));

function masklenOf(cidr: string): number | null {
  const slash = cidr.indexOf('/');
  if (slash === -1) return null;
  const len = cidr.slice(slash + 1);
  return /^\d{1,3}$/.test(len) ? Number(len) : null;
}

function isNetworkSubnet(subnet: string): boolean {
  if (!subnet.includes('/')) return false;
  const host = subnet.split('/')[0];
  if (isIP(host) === 0) return false;
  const masklen = masklenOf(subnet);
  const maxLen = isIP(host) === 6 ? 128 : 32;
  return masklen !== null && masklen > 0 && masklen < maxLen;
}

const dbInterfaceSelect = {
  id: true,
  name: true,
  macAddress: true,
  type: true,
  enabled: true,
  markConnected: true,
  ipAddresses: {
    where: { deletedAt: null },
    select: {
      id: true,
      address: true,
      organizationId: true,
      _count: { select: { gateways: true, vrrpForPrefixes: true } },
    },
  },
} satisfies Prisma.InterfaceSelect;

type DbInterface = Prisma.InterfaceGetPayload<{ select: typeof dbInterfaceSelect }>;
type DbIp = DbInterface['ipAddresses'][number];

// Empty / all-zero MACs (loopback, WireGuard/NetBird tunnels) can't disambiguate interfaces, so those NICs key on name.
function usableMac(mac: string): string | null {
  // Shared canonicaliser (colon-lowercase) — the same form the DB write extension and normalizeDbMac use, so live↔DB MAC matching stays consistent.
  const normalized = formatMacAddress(mac);
  if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(normalized)) return null;
  if (normalized === '00:00:00:00:00:00') return null;
  return normalized;
}

type ParsedPresenceEntry = z.infer<typeof ZctrlPresenceInterfaceSchema>;

function parseInterfacesJson(interfacesJson: string): ParsedPresenceEntry[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(interfacesJson);
  } catch {
    return null;
  }
  const parsed = z.array(ZctrlPresenceInterfaceSchema).safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function coalesceNics(entries: ParsedPresenceEntry[]): LiveNic[] {
  const byKey = new Map<string, { name: string; mac: string | null; anchor: boolean; ips: Map<string, LiveIp> }>();
  for (const entry of entries) {
    if (isIP(entry.ip) === 0) continue;
    const mac = usableMac(entry.mac);
    const key = mac ?? `name:${entry.iface}`;
    // vlan subinterfaces and bonds never become rows, so they can't name or rename one
    if (entry.iface.includes('.') || entry.iface.startsWith('bond') || byKey.has(key)) continue;
    byKey.set(key, { name: entry.iface, mac, anchor: false, ips: new Map() });
  }
  // a vlan or bond ip lands on the physical nic sharing its mac, where IPAM stores it; skipping it would retire that row
  for (const entry of entries) {
    if (isIP(entry.ip) === 0) continue;
    const mac = usableMac(entry.mac);
    const key = mac ?? `name:${entry.iface}`;
    let nic = byKey.get(key);
    // the enumerator omits nics without an ipv4, so a parent carrying only vlans/bonds is anchored by mac
    if (!nic && mac) {
      nic = { name: entry.iface, mac, anchor: true, ips: new Map() };
      byKey.set(key, nic);
    }
    if (!nic) continue;
    // First occurrence wins: connected entries precede the enumerator's L3-routed pseudo-entries that reuse this (iface, ip), so the dupes drop and the connected subnet's real mask is kept.
    if (!nic.ips.has(entry.ip)) {
      // Host IP rendered as ip/prefixlen (borrowing the connected subnet's mask), matching how netplan/UFW read IPs.
      const len = masklenOf(entry.subnet);
      nic.ips.set(entry.ip, {
        address: len !== null ? `${entry.ip}/${len}` : entry.ip,
        subnet: entry.subnet.includes('/') ? entry.subnet : null,
      });
    }
  }
  return [...byKey.values()].map((nic) => ({ ...nic, ips: [...nic.ips.values()] }));
}

function extractLiveGateways(entries: ParsedPresenceEntry[]): LiveGateway[] {
  const seen = new Set<string>();
  const result: LiveGateway[] = [];
  for (const entry of entries) {
    // Routed entries carry the next-hop used to REACH the subnet, not a gateway FOR it.
    // The in-subnet check also drops routed entries from pre-marker agents.
    if (entry.routed === true) continue;
    if (!isValidInterfaceName(entry.iface)) continue;
    if (!entry.gateway || isIP(entry.gateway) !== 4) continue;
    if (!isNetworkSubnet(entry.subnet)) continue;
    if (!ipInCidr(entry.gateway, entry.subnet)) continue;
    const key = `${entry.subnet}|${entry.gateway}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ subnet: entry.subnet, gatewayIp: entry.gateway });
  }
  return result;
}

// Reflects live zone controller presence (Redis-only — the spoke's leader-election registry) into durable Device(role=Bridge)/Bridge rows and their Interface/IpAddress inventory, because the UI and netplan/UFW renderers read the DB, not Redis.
// Liveness (online/leader) is NOT persisted — ZctrlsService derives it from Redis at read time. NICs match by MAC (live name/IP set wins, absent NICs disabled); background job → no request context → unscoped raw Prisma with an explicit organizationId (the zone's owner).
@Injectable()
export class ZctrlPresenceReconcilerService {
  private running = false;
  // deviceId -> last persisted signature (version + interfaces_json); an unchanged signature short-circuits the tick before any DB read.
  private readonly known = new Map<string, string>();
  // deviceId -> DB interface ids absent from the last clean snapshot; a NIC is torn down on its second consecutive miss.
  private readonly missing = new Map<string, Set<string>>();
  // presence key -> resolved zone controller; a resolution is final once stable, so ticks skip the lookup.
  private readonly resolved = new Map<string, ResolvedZctrl>();

  constructor(
    private readonly prisma: PrismaClient,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Logger(ZctrlPresenceReconcilerService.name) private readonly logger: LoggerService,
    private readonly deviceTelemetrySync: DeviceTelemetrySync,
    private readonly eventLog: EventLogService,
  ) {}

  @Cron(CronExpression.EVERY_30_SECONDS, { name: 'zctrl-presence-reconciler' })
  async handleCron(): Promise<void> {
    if (this.running) {
      this.logger.warn('Skipping zone controller presence reconcile — previous run still in flight');
      return;
    }
    this.running = true;
    try {
      await this.reconcile();
    } catch (error) {
      this.logger.error(`Zone controller presence reconcile failed: ${getErrorMessage(error)}`);
    } finally {
      this.running = false;
    }
  }

  private async reconcile(): Promise<void> {
    const keys = await scanKeys(this.redis, REDIS_KEYS.zctrlInstanceScanAll);
    if (keys.length === 0) return;

    const keysByZone = new Map<string, string[]>();
    for (const key of keys) {
      const zoneId = key.split(':bridge:instance:')[0];
      if (!zoneId) continue;
      const existing = keysByZone.get(zoneId);
      if (existing) existing.push(key);
      else keysByZone.set(zoneId, [key]);
    }

    const zones = await this.prisma.zone.findMany({
      where: { id: { in: [...keysByZone.keys()] }, deletedAt: null },
      select: { id: true, organizationId: true },
    });
    const orgByZone = new Map(zones.map((z) => [z.id, z.organizationId]));

    for (const [zoneId, zoneKeys] of keysByZone) {
      const organizationId = orgByZone.get(zoneId);
      if (!organizationId) {
        this.logger.warn(`Zone ${zoneId} not found (or deleted) — skipping its zone controllers`);
        continue;
      }
      for (const key of zoneKeys) {
        // Per-instance isolation: one zone controller's reconcile throwing (tx/DB error) must not abort the
        // whole cron run and starve every later zone controller until the next tick. Log and carry on.
        try {
          await this.reconcileInstance(zoneId, organizationId, key);
        } catch (error) {
          this.logger.error(`Zone controller reconcile failed for ${key}: ${getErrorMessage(error)}`);
        }
      }
    }
  }

  private async reconcileInstance(zoneId: string, organizationId: string, key: string): Promise<void> {
    const parsed = ZoneControllerPresenceHashSchema.safeParse(await this.redis.hgetall(key));
    if (!parsed.success) {
      this.logger.warn(`Malformed zone controller presence hash at ${key} — skipping`);
      return;
    }
    const {
      instance_id: instanceId,
      brokkr_worker_version: bridgeVersion,
      brokkr_live_version: brokkrLiveVersion,
      interfaces_json: interfacesJson,
    } = parsed.data;
    let zctrl = this.resolved.get(key);
    const version = bridgeVersion ?? '';
    const liveVersion = brokkrLiveVersion ?? null;
    // `\x01` sentinel: absent interfaces_json (cacheable) vs empty/"" (retry-worthy) — a bare
    // `?? ''` collapses both and can silently skip the malformed-JSON retry on the next tick.
    const signature = `${version}\x00${liveVersion ?? ''}\x00${interfacesJson ?? '\x01'}`;

    if (zctrl && this.known.get(zctrl.deviceId) === signature) return;
    if (!zctrl) {
      zctrl = await this.resolveZctrl(zoneId, organizationId, instanceId);
      // Writing the presence row now would split one zone controller in two; the next tick resolves again.
      if (!zctrl.stable) return;
      this.resolved.set(key, zctrl);
      if (this.known.get(zctrl.deviceId) === signature) return;
    }
    const deviceId = zctrl.deviceId;
    const additiveOnly = zctrl.operatorDevice;

    await this.prisma.device.upsert({
      where: { id: deviceId },
      create: {
        id: deviceId,
        name: zctrl.name,
        role: DeviceRole.Bridge,
        status: DeviceStatus.ACTIVE,
        supplierId: organizationId,
        zoneId,
        bridge: {
          create: {
            bridgeVersion: version,
            brokkrLiveVersion: liveVersion,
            lastSeenAt: new Date(),
          },
        },
      },
      update: {
        bridge: {
          upsert: {
            create: {
              bridgeVersion: version,
              brokkrLiveVersion: liveVersion,
              lastSeenAt: new Date(),
            },
            update: { bridgeVersion: version, brokkrLiveVersion: liveVersion, lastSeenAt: new Date() },
          },
        },
      },
    });
    await assignInternalName(this.prisma, deviceId, DEVICE_NAME_PREFIXES.Bridge[0]);

    // Absent/malformed interfaces_json means "no data this tick", not "no NICs" — skip NIC
    // sync rather than disabling the zone controller's whole interface set.
    let cacheable = interfacesJson === undefined; // no NIC data this tick → nothing to sync, cacheable
    if (interfacesJson !== undefined) {
      const entries = parseInterfacesJson(interfacesJson);
      if (entries === null) {
        this.logger.warn(
          `Malformed interfaces_json for zone controller ${instanceId} (zone ${zoneId}) — skipping NIC sync`,
        );
      } else if (entries.length === 0) {
        this.logger.warn(
          `Empty interfaces_json for zone controller ${instanceId} (zone ${zoneId}) — skipping NIC sync`,
        );
      } else {
        const liveNics = coalesceNics(entries);
        const liveGateways = extractLiveGateways(entries);
        const synced = await this.prisma.$transaction(async (tx) => {
          const result = await this.reconcileInterfaces(
            tx,
            deviceId,
            zoneId,
            organizationId,
            liveNics,
            liveGateways,
            additiveOnly,
          );
          const mappedWanIps: string[] = [];
          for (const entry of entries) {
            if (!entry.wan_ip || entry.wan_ip === entry.ip) continue;
            const outcome = await ensureNatMapping(tx, {
              outsideAddress: entry.wan_ip,
              insideAddress: entry.ip,
              organizationId,
              deviceId,
            });
            if (outcome !== 'linked' && outcome !== 'unchanged') {
              this.logger.warn(
                `WAN address ${entry.wan_ip} of zone controller ${instanceId} (zone ${zoneId}) not mapped to ${entry.ip}: ${outcome}`,
              );
              continue;
            }
            mappedWanIps.push(entry.wan_ip);
          }
          // a controller has one wan address: once the reported one is mapped, any other outside row into this device is stale
          if (mappedWanIps.length > 0) await clearStaleNatMappings(tx, deviceId, mappedWanIps);
          return result;
        });
        cacheable = synced.cacheable;
        // recorded only after commit: a rolled-back tick must not count as a miss
        if (synced.missedNow) {
          if (synced.missedNow.size > 0) this.missing.set(deviceId, synced.missedNow);
          else this.missing.delete(deviceId);
        }
      }
    }

    this.deviceTelemetrySync.markDirty([deviceId]);
    // Cache stays stale on a skipped sync (retry rather than trust bad input) and on a deferred
    // teardown (the next tick must re-read the same snapshot to confirm the miss).
    if (cacheable) {
      this.known.set(deviceId, signature);
    }
    this.logger.debug(`Reconciled zone controller ${instanceId} (zone ${zoneId})`);
  }

  // An id of the form bridge-{zone5}-{device5} (any domain) names an existing zone controller in that zone by the
  // last 5 characters of its id: presence attaches to it. Anything else keeps a row keyed by the instance id.
  private async resolveZctrl(zoneId: string, organizationId: string, instanceId: string): Promise<ResolvedZctrl> {
    const presenceRow: ResolvedZctrl = {
      deviceId: zctrlDeviceId(zoneId, instanceId),
      name: instanceId,
      stable: true,
      operatorDevice: false,
    };
    const parsed = parseZctrlHostname(instanceId);
    if (!parsed || parsed.zoneSuffix !== uuidSuffix(zoneId)) return presenceRow;

    // The reported id verbatim: presence overlays, alerts and heartbeats all key on Device.name == instance id.
    const name = instanceId;
    const liveZctrl = { supplierId: organizationId, zoneId, role: DeviceRole.Bridge, deletedAt: null };
    const candidates = await this.prisma.device.findMany({
      where: { ...liveZctrl, id: { endsWith: parsed.deviceSuffix } },
      select: { id: true, name: true },
      take: 2,
    });
    if (candidates.length > 1) {
      this.logger.warn(
        `Zone controller ${instanceId} in zone ${zoneId} matches more than one live zone controller by id suffix; recording it as a new zone controller`,
      );
      return presenceRow;
    }
    const [match] = candidates;
    if (!match) return presenceRow;
    // renamed on an earlier tick: keep attaching to it
    if (match.name === name) return this.attach(match.id, name, zoneId, organizationId);

    const holder = await this.prisma.device.findFirst({
      where: { supplierId: organizationId, zoneId, name, deletedAt: null },
      select: { id: true },
    });
    // another replica renamed it between the two reads
    if (holder?.id === match.id) return this.attach(match.id, name, zoneId, organizationId);
    if (holder) {
      this.logger.warn(
        `Zone controller ${instanceId} in zone ${zoneId}: device ${holder.id} already holds the name; attaching to the presence-created row instead of renaming the candidate`,
      );
      return presenceRow;
    }

    try {
      const renamed = await this.prisma.device.updateMany({
        where: { id: match.id, ...liveZctrl, name: match.name },
        data: { name },
      });
      if (renamed.count === 1) return this.attach(match.id, name, zoneId, organizationId);
      this.logger.warn(
        `Zone controller ${match.id} changed while it was being renamed to ${name}; skipping this tick and retrying`,
      );
    } catch (error) {
      // a concurrent writer took the name between the check and the update
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
      this.logger.warn(`Zone controller ${match.id} could not take the name ${name}; skipping this tick and retrying`);
    }
    return { ...presenceRow, stable: false };
  }

  // First attach promotes a PLANNED device to ACTIVE; the status pin leaves every other status alone.
  private async attach(deviceId: string, name: string, zoneId: string, organizationId: string): Promise<ResolvedZctrl> {
    const promoted = await this.prisma.device.updateMany({
      where: { id: deviceId, status: DeviceStatus.PLANNED, deletedAt: null },
      data: { status: DeviceStatus.ACTIVE },
    });
    if (promoted.count === 1) {
      this.logger.log(
        `Promoted zone controller device ${deviceId} PLANNED -> ACTIVE on first presence (zone ${zoneId})`,
      );
      await this.eventLog.recordBestEffort({
        organizationId,
        tier: 'ACTIVITY',
        durability: 'BEST_EFFORT',
        resource: 'bridge-device',
        action: 'promoted',
        actionKey: 'bridge-device.promoted',
        actorType: 'SYSTEM',
        actorLabel: 'presence',
        targetId: deviceId,
        outcome: 'SUCCEEDED',
        requestId: randomUUID(),
        metadata: { from: DeviceStatus.PLANNED, to: DeviceStatus.ACTIVE, trigger: 'presence-attached' },
      });
    }
    return { deviceId, name, stable: true, operatorDevice: true };
  }

  // MAC-less NICs are stored VIRTUAL so UFW's overlay derivation finds them; connected subnets
  // become zone Prefixes first so the netplan/UFW containment queries can classify the IPs.
  private async reconcileInterfaces(
    tx: Prisma.TransactionClient,
    deviceId: string,
    zoneId: string,
    organizationId: string,
    liveNics: LiveNic[],
    liveGateways: LiveGateway[],
    additiveOnly: boolean,
  ): Promise<InterfaceSyncResult> {
    // A forged presence hash could plant shell metacharacters that reach the UFW iptables
    // renderer via Interface.name — drop unsafe names (mirrors assertValidInterfaceName).
    const safeNics = liveNics.filter((nic) => {
      if (isValidInterfaceName(nic.name)) return true;
      this.logger.warn(`Skipping NIC with an unsafe name on device ${deviceId}`);
      return false;
    });

    // Every name unsafe (wholly forged hash): skip, or the absent-NIC cleanup below would
    // disable the entire existing inventory off untrustworthy input.
    if (safeNics.length === 0) {
      this.logger.warn(`No usable NICs for device ${deviceId} — skipping NIC sync`);
      return { cacheable: false };
    }

    // the netbird overlay is one address space for every zone: its addresses sit with the
    // organization that owns the Netbird VRF, in no VRF and under that organization's prefix
    const overlayNic = safeNics.find((nic) => !nic.mac && nic.name === OVERLAY_IFACE_NAME);
    const netbirdOwners = overlayNic
      ? await tx.vrf.findMany({
          where: { name: OVERLAY_VRF_NAME, deletedAt: null },
          distinct: ['organizationId'],
          select: { organizationId: true },
          take: 2,
        })
      : [];
    const netbirdOrgId = netbirdOwners.length === 1 ? netbirdOwners[0]?.organizationId : undefined;
    if (overlayNic && !netbirdOrgId) {
      this.logger.warn(
        `${netbirdOwners.length === 0 ? 'No organization owns' : 'More than one organization owns'} a live ${OVERLAY_VRF_NAME} VRF; filing the ${OVERLAY_IFACE_NAME} addresses of device ${deviceId} under its zone`,
      );
    }
    const ipScope = (nic: LiveNic) =>
      nic === overlayNic && netbirdOrgId ? { organizationId: netbirdOrgId, zoneId: null } : { organizationId, zoneId };

    await this.ensurePrefixes(
      tx,
      { organizationId, zoneId },
      netbirdOrgId ? safeNics.filter((nic) => nic !== overlayNic) : safeNics,
    );
    // the migration made the overlay prefix only for ranges in use then: a fresh stack or a new range has none
    if (overlayNic && netbirdOrgId) {
      await this.ensurePrefixes(tx, { organizationId: netbirdOrgId, zoneId: null }, [overlayNic], 'Netbird overlay');
    }
    await this.ensureGateways(tx, zoneId, organizationId, liveGateways);

    const dbIfaces = await tx.interface.findMany({
      where: { deviceId, deletedAt: null },
      select: dbInterfaceSelect,
    });

    const matched = new Set<string>();
    // Canonical MAC -> the live NIC name keeping it this tick (see claimMac).
    const macHolders = new Map<string, string>();
    // In-place renames/creates can transiently collide on the partial unique index (deviceId,
    // name WHERE deletedAt IS NULL) — defer them to teardown → park → create → finalize below.
    const renames: Array<{ id: string; name: string }> = [];
    const toCreate: LiveNic[] = [];
    for (const nic of safeNics) {
      const dbIface = this.matchInterface(dbIfaces, nic, matched);
      if (!dbIface) {
        if (!nic.anchor) toCreate.push(nic);
        continue;
      }
      matched.add(dbIface.id);
      const data: Prisma.InterfaceUncheckedUpdateInput = {};
      const currentMac = normalizeDbMac(dbIface.macAddress);
      const nextMac = nic.mac && nic.mac !== currentMac ? this.claimMac(macHolders, deviceId, nic, currentMac) : null;
      if (nextMac) data.macAddress = nextMac;
      else if (currentMac) macHolders.set(currentMac, nic.name);
      if (!nic.mac && dbIface.type !== InterfaceType.VIRTUAL) data.type = InterfaceType.VIRTUAL;
      if (!dbIface.enabled) data.enabled = true; // re-enable a NIC that came back
      if (!dbIface.markConnected) data.markConnected = true;
      if (Object.keys(data).length > 0) await tx.interface.update({ where: { id: dbIface.id }, data });
      if (!nic.anchor && dbIface.name !== nic.name) renames.push({ id: dbIface.id, name: nic.name }); // live name wins
      if (nic === overlayNic && netbirdOrgId) {
        // a row filed under another organization is invisible to ensureIpAddress, which would add a second live row
        for (const ip of dbIface.ipAddresses.filter((row) => row.organizationId !== netbirdOrgId)) {
          const moved = await tx.$executeRaw(Prisma.sql`
            UPDATE "IpAddress" ip
            SET "organizationId" = ${netbirdOrgId}, "vrfId" = NULL, "updatedAt" = now()
            WHERE ip.id = ${ip.id}
              AND ip."deletedAt" IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM "IpAddress" kept
                WHERE kept."organizationId" = ${netbirdOrgId}
                  AND kept."vrfId" IS NULL
                  AND kept."deletedAt" IS NULL
                  AND host(kept.address) = host(ip.address)
              )
          `);
          if (moved > 0) {
            this.logger.log(
              `Moved overlay IP ${ip.address} of interface ${dbIface.id} from organization ${ip.organizationId} to ${netbirdOrgId}`,
            );
            continue;
          }
          this.logger.log(
            `Organization ${netbirdOrgId} already holds overlay IP ${ip.address}; retiring the row of interface ${dbIface.id}`,
          );
          await this.retireIp(tx, ip, dbIface.id);
        }
      }
      // IPs key off interfaceId, not name, so reconcile matched NICs inline (before teardown): a card
      // swap that moves an IP onto a matched NIC then guards the absent NIC's IP retirement below.
      await this.reconcileIps(tx, {
        interfaceId: dbIface.id,
        deviceId,
        ...ipScope(nic),
        existingIps: dbIface.ipAddresses,
        ips: nic.ips,
        retireAbsent: !additiveOnly,
      });
    }

    // A partially-forged hash must not tear down or rename real inventory, and a rename onto a still-held name wedges reconcile.
    // An operator device skips both too: bonds, VLANs and NICs without IPv4 never appear in presence.
    if (safeNics.length === liveNics.length && !additiveOnly) {
      const liveNames = new Set(safeNics.filter((nic) => !nic.anchor).map((nic) => nic.name));
      const missedBefore = this.missing.get(deviceId) ?? new Set<string>();
      const missedNow = new Set<string>();
      // Teardown first: soft-delete evicts each departing name from the partial-unique index,
      // freeing it for a survivor's rename or a new NIC.
      for (const dbIface of dbIfaces) {
        if (matched.has(dbIface.id)) continue;
        // A NIC absent from a single snapshot (a zone controller mid-restart) keeps its rows until a second
        // miss — unless a live NIC now holds its name and needs the index slot this tick.
        if (!missedBefore.has(dbIface.id) && !liveNames.has(dbIface.name)) {
          missedNow.add(dbIface.id);
          continue;
        }
        await tx.interface.update({ where: { id: dbIface.id }, data: { enabled: false, deletedAt: new Date() } });
        for (const ip of dbIface.ipAddresses) await this.retireIp(tx, ip, dbIface.id);
      }
      // Phase 1: park each renamed survivor on a temp name, freeing its OLD name.
      for (const r of renames) await tx.interface.update({ where: { id: r.id }, data: { name: `__tmp__${r.id}` } });
      // Creates are now safe: every conflicting name (departing + vacated-by-rename) has been freed.
      for (const nic of toCreate) {
        await this.createLiveNic(tx, deviceId, ipScope(nic), nic, this.claimMac(macHolders, deviceId, nic, null));
      }
      // Phase 2: survivors take their final live names.
      for (const r of renames) await tx.interface.update({ where: { id: r.id }, data: { name: r.name } });
      return { cacheable: missedNow.size === 0, missedNow };
    } else {
      // Unsafe tick or operator device: teardown + renames are skipped, so only create NICs whose name isn't already held
      // by a current DB interface — a colliding create waits for a clean tick rather than aborting the tx.
      const held = new Set(dbIfaces.map((i) => i.name));
      for (const nic of toCreate) {
        if (held.has(nic.name)) continue;
        await this.createLiveNic(tx, deviceId, ipScope(nic), nic, this.claimMac(macHolders, deviceId, nic, null));
      }
    }

    return { cacheable: true };
  }

  private async createLiveNic(
    tx: Prisma.TransactionClient,
    deviceId: string,
    ipScope: { organizationId: string; zoneId: string | null },
    nic: LiveNic,
    macAddress: string | null,
  ): Promise<void> {
    const created = await tx.interface.create({
      data: {
        deviceId,
        name: nic.name,
        macAddress,
        enabled: true,
        markConnected: true,
        type: nic.mac ? null : InterfaceType.VIRTUAL,
      },
      select: { id: true },
    });
    await this.reconcileIps(tx, {
      interfaceId: created.id,
      deviceId,
      ...ipScope,
      existingIps: [],
      ips: nic.ips,
      retireAbsent: true,
    });
  }

  // The partial unique index (deviceId, lower(macAddress)) aborts the whole tick if a second live row takes a held MAC,
  // so the later claimant does not take it: a new row is stored MAC-less, a matched row keeps its currentMac.
  private claimMac(
    holders: Map<string, string>,
    deviceId: string,
    nic: LiveNic,
    currentMac: string | null,
  ): string | null {
    if (!nic.mac) return null;
    const holder = holders.get(nic.mac);
    if (holder !== undefined) {
      const outcome = currentMac
        ? `leaving ${nic.name} on its stored ${currentMac}`
        : `storing ${nic.name} without one`;
      this.logger.warn(
        `NICs ${holder} and ${nic.name} on zone controller device ${deviceId} share MAC ${nic.mac} — ${outcome}`,
      );
      return null;
    }
    holders.set(nic.mac, nic.name);
    return nic.mac;
  }

  // DB rows may hold hyphen/uppercase MACs (the API's normalizeMac only trims) — canonicalize
  // the DB side before comparing or a hyphen-MAC row is missed and duplicated.
  private matchInterface(dbIfaces: DbInterface[], nic: LiveNic, matched: Set<string>): DbInterface | null {
    if (nic.mac) {
      const byMac = dbIfaces.find((i) => !matched.has(i.id) && normalizeDbMac(i.macAddress) === nic.mac);
      if (byMac) return byMac;
    }
    if (nic.anchor) return null;
    return dbIfaces.find((i) => !matched.has(i.id) && i.name === nic.name) ?? null;
  }

  private async reconcileIps(
    tx: Prisma.TransactionClient,
    params: {
      interfaceId: string;
      deviceId: string;
      organizationId: string;
      zoneId: string | null;
      existingIps: DbIp[];
      ips: LiveIp[];
      retireAbsent: boolean;
    },
  ): Promise<void> {
    const { interfaceId, deviceId, organizationId, zoneId, existingIps, ips, retireAbsent } = params;
    // Host portion of each CIDR ("10.0.0.1/24" -> "10.0.0.1"); the mask isn't part of the identity.
    const liveHosts = new Set(ips.map((ip) => ip.address.split('/')[0]));

    for (const ip of ips) {
      const outcome = await ensureIpAddress(tx, { address: ip.address, interfaceId, deviceId, organizationId, zoneId });
      // `invalid`/`assigned-elsewhere` mean the live IP couldn't be reflected —
      // log it rather than let Redis and the DB silently diverge.
      if (outcome === 'invalid' || outcome === 'assigned-elsewhere') {
        this.logger.warn(`Skipped IP ${ip.address} on interface ${interfaceId} (${outcome})`);
      }
    }

    if (!retireAbsent) return;
    for (const ip of existingIps) {
      if (!liveHosts.has(ip.address.split('/')[0])) await this.retireIp(tx, ip, interfaceId);
    }
  }

  // A Gateway or VRRP VIP row keeps pointing at a retired address, so it is detached instead of
  // soft-deleted and ensureIpAddress re-attaches it when its NIC returns.
  private async retireIp(tx: Prisma.TransactionClient, ip: DbIp, interfaceId: string): Promise<void> {
    const isReferenced = ip._count.gateways > 0 || ip._count.vrrpForPrefixes > 0;
    // interfaceId guard: skip if an earlier ensureIpAddress moved this IP to another NIC in this
    // same pass (the snapshot still lists it here).
    const retired = await tx.ipAddress.updateMany({
      where: { id: ip.id, interfaceId, deletedAt: null },
      data: isReferenced ? { interfaceId: null } : { deletedAt: new Date() },
    });
    const released = retired.count > 0 ? await releasePrimaryIpSlots(tx, [ip.id]) : [];
    if (released.length > 0) this.logger.log(`Retired IP ${ip.address}${describeReleasedSlots(released)}`);
  }

  // A containing live prefix wins, so a roleless connected /24 cannot shadow a roled supernet. The
  // exact-CIDR guard is VRF-blind: prefix resolution is org-scoped, so two rows for one CIDR are ambiguous.
  private async ensurePrefixes(
    tx: Prisma.TransactionClient,
    scope: { organizationId: string; zoneId: string | null },
    liveNics: LiveNic[],
    description: string | null = null,
  ): Promise<void> {
    const { organizationId, zoneId } = scope;
    const subnets = new Set<string>();
    for (const nic of liveNics) {
      for (const ip of nic.ips) {
        if (ip.subnet && isNetworkSubnet(ip.subnet)) subnets.add(ip.subnet);
      }
    }
    if (subnets.size === 0) return;

    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${ipamScopeLockKey('prefix', organizationId, null)}))`,
    );

    // a zoneless prefix is looked for among its organization's own
    const sameScope =
      zoneId === null ? Prisma.sql`"organizationId" = ${organizationId}` : Prisma.sql`"zoneId" = ${zoneId}`;
    for (const subnet of subnets) {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "Prefix" (id, prefix, status, "organizationId", "zoneId", description, "createdAt", "updatedAt")
        SELECT gen_random_uuid(), ${subnet}::cidr, 'ACTIVE'::"PrefixStatus", ${organizationId}, ${zoneId}, ${description}, now(), now()
        WHERE NOT EXISTS (
          SELECT 1 FROM "Prefix"
          WHERE ${sameScope}
            AND "deletedAt" IS NULL
            AND family(prefix) = family(${subnet}::cidr)
            AND prefix >>= ${subnet}::cidr
        )
        AND NOT EXISTS (
          SELECT 1 FROM "Prefix"
          WHERE "organizationId" = ${organizationId}
            AND "deletedAt" IS NULL
            AND prefix = ${subnet}::cidr
        )
      `);
    }
  }

  private async ensureGateways(
    tx: Prisma.TransactionClient,
    zoneId: string,
    organizationId: string,
    gateways: LiveGateway[],
  ): Promise<void> {
    if (gateways.length === 0) return;

    for (const gw of gateways) {
      // Exact-CIDR match only: binding a zone controller's default gateway to a containing supernet would
      // hand sibling child subnets a router they cannot reach.
      const prefixRows = await tx.$queryRaw<PrefixPointerRow[]>(
        Prisma.sql`
          SELECT id, "vrrpVipId", "vrfId" FROM "Prefix"
          WHERE "zoneId" = ${zoneId} AND "deletedAt" IS NULL AND prefix = ${gw.subnet}::cidr
          ORDER BY "vrfId" ASC NULLS FIRST, id ASC
          LIMIT 1
        `,
      );
      let prefix = prefixRows[0];
      if (!prefix) {
        // A miss here means only a covering supernet exists. Materialize the exact child, inheriting
        // the supernet's VRF, so the gateway binds to its own L2 scope rather than the supernet's.
        const supernetRows = await tx.$queryRaw<Array<{ id: string; vrfId: string | null }>>(
          Prisma.sql`
            SELECT id, "vrfId" FROM "Prefix"
            WHERE "zoneId" = ${zoneId} AND "deletedAt" IS NULL AND prefix >>= ${gw.subnet}::cidr
            ORDER BY masklen(prefix) DESC, "vrfId" ASC NULLS FIRST, id ASC
            LIMIT 1
          `,
        );
        const supernet = supernetRows[0];
        if (!supernet) continue;
        await tx.$executeRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${ipamScopeLockKey('prefix', organizationId, null)}))`,
        );
        // Inherit the supernet's vlan/role/parent so the child never shadows operator config.
        // The NOT-EXISTS mirrors Prefix_active_unique so a same-CIDR row elsewhere cannot abort the sync.
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO "Prefix" (id, prefix, status, "organizationId", "zoneId", "vrfId", "vlanId", "prefixRoleId", "parentId", "createdAt", "updatedAt")
          SELECT gen_random_uuid(), ${gw.subnet}::cidr, 'ACTIVE'::"PrefixStatus", ${organizationId}, ${zoneId}, s."vrfId", s."vlanId", s."prefixRoleId", s.id, now(), now()
          FROM "Prefix" s
          WHERE s.id = ${supernet.id}
            AND NOT EXISTS (
              SELECT 1 FROM "Prefix"
              WHERE "organizationId" = ${organizationId}
                AND "deletedAt" IS NULL
                AND "vrfId" IS NOT DISTINCT FROM s."vrfId"
                AND prefix = ${gw.subnet}::cidr
            )
        `);
        const createdRows = await tx.$queryRaw<PrefixPointerRow[]>(
          Prisma.sql`
            SELECT id, "vrrpVipId", "vrfId" FROM "Prefix"
            WHERE "zoneId" = ${zoneId} AND "deletedAt" IS NULL AND prefix = ${gw.subnet}::cidr
            ORDER BY "vrfId" ASC NULLS FIRST, id ASC
            LIMIT 1
          `,
        );
        prefix = createdRows[0];
        if (!prefix) {
          this.logger.log(
            `Gateway ${gw.gatewayIp} for ${gw.subnet}: exact prefix exists outside zone ${zoneId} ` +
              `(org/vrf unique) — not binding a zone-scoped gateway across zones`,
          );
          continue;
        }
      }
      await this.healPrefixPointers(tx, organizationId, prefix);
      // Any existing Gateway row parks the prefix: auto-derivation is bootstrap-only, so a cleared
      // gateway is never re-imposed and operator rows are never contested.
      const existingRows = await tx.gateway.findFirst({ where: { prefixId: prefix.id }, select: { id: true } });
      if (existingRows) continue;

      await this.lockGatewayScope(tx, organizationId, prefix.vrfId);

      // Re-check under lock: an operator may have added a gateway between the initial
      // SELECT and the lock acquisition.
      const gwUnderLock = await tx.gateway.findFirst({ where: { prefixId: prefix.id }, select: { id: true } });
      if (gwUnderLock) {
        this.logger.log(`Prefix ${prefix.id} gained a gateway row concurrently — skipping auto-derived gateway`);
        continue;
      }

      // Atomic upsert: INSERT ... ON CONFLICT DO NOTHING eliminates the SELECT-then-INSERT
      // race between concurrent reconcilers in the same org/VRF.
      const ipRows = await tx.$queryRaw<Array<{ id: string }>>(
        Prisma.sql`
          INSERT INTO "IpAddress" (id, address, status, "organizationId", "vrfId", "createdAt", "updatedAt")
          SELECT gen_random_uuid(), ${gw.gatewayIp}::inet, 'ACTIVE'::"IpStatus", ${organizationId}, ${prefix.vrfId}, now(), now()
          WHERE NOT EXISTS (
            SELECT 1 FROM "IpAddress"
            WHERE "organizationId" = ${organizationId}
              AND "deletedAt" IS NULL
              AND "vrfId" IS NOT DISTINCT FROM ${prefix.vrfId}
              AND host(address) = host(${gw.gatewayIp}::inet)
          )
          RETURNING id
        `,
      );
      let gatewayIpId: string;
      if (ipRows[0]) {
        gatewayIpId = ipRows[0].id;
      } else {
        const existing = await tx.$queryRaw<Array<{ id: string }>>(
          Prisma.sql`
            SELECT id FROM "IpAddress"
            WHERE "organizationId" = ${organizationId}
              AND "deletedAt" IS NULL
              AND "vrfId" IS NOT DISTINCT FROM ${prefix.vrfId}
              AND host(address) = host(${gw.gatewayIp}::inet)
            LIMIT 1
          `,
        );
        if (!existing[0]) continue;
        gatewayIpId = existing[0].id;
      }

      await tx.gateway.create({
        data: { prefixId: prefix.id, gatewayIpId, vrfId: prefix.vrfId, routingPriority: 100 },
      });
    }
  }

  // Lock scope matches IpAddress dedup scope (org + VRF), not prefix — two prefixes
  // sharing a VRF must not race on the same gateway IP.
  private async lockGatewayScope(
    tx: Prisma.TransactionClient,
    organizationId: string,
    vrfId: string | null,
  ): Promise<void> {
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${ipamGatewayLockKey(organizationId, vrfId)}))`,
    );
  }

  // Pointers left at a soft-deleted address drop the DHCP router or the VRRP VIP: re-point them at the
  // live row with the same host address, or restore the row detached (the shape retireIp leaves).
  private async healPrefixPointers(
    tx: Prisma.TransactionClient,
    organizationId: string,
    prefix: PrefixPointerRow,
  ): Promise<void> {
    const references: Prisma.IpAddressWhereInput[] = [{ gateways: { some: { prefixId: prefix.id } } }];
    if (prefix.vrrpVipId) references.push({ id: prefix.vrrpVipId });
    const dangling = await tx.ipAddress.findMany({
      where: { deletedAt: { not: null }, OR: references },
      select: { id: true, address: true },
    });
    if (dangling.length === 0) return;

    await this.lockGatewayScope(tx, organizationId, prefix.vrfId);
    for (const dead of dangling) {
      const live = await tx.$queryRaw<Array<{ id: string }>>(
        Prisma.sql`
          SELECT id FROM "IpAddress"
          WHERE "organizationId" = ${organizationId}
            AND "deletedAt" IS NULL
            AND "vrfId" IS NOT DISTINCT FROM ${prefix.vrfId}
            AND host(address) = host(${dead.address}::inet)
          LIMIT 1
        `,
      );
      if (live[0]) {
        if (prefix.vrrpVipId === dead.id) {
          await tx.prefix.updateMany({
            where: { id: prefix.id, vrrpVipId: dead.id },
            data: { vrrpVipId: live[0].id },
          });
        }
        const twins = await tx.gateway.findMany({
          where: { prefixId: prefix.id, gatewayIpId: live[0].id },
          select: { id: true, vrfId: true, routingPriority: true },
        });
        for (const twin of twins) {
          const shadow = await tx.gateway.findFirst({
            where: { prefixId: prefix.id, gatewayIpId: dead.id, vrfId: twin.vrfId },
            select: { id: true, routingPriority: true },
          });
          if (!shadow) continue;
          const routingPriority = foldRoutingPriority(shadow.routingPriority, twin.routingPriority);
          await tx.gateway.delete({ where: { id: twin.id } });
          if (routingPriority !== shadow.routingPriority) {
            await tx.gateway.update({ where: { id: shadow.id }, data: { routingPriority } });
          }
        }
        await tx.gateway.updateMany({
          where: { prefixId: prefix.id, gatewayIpId: dead.id },
          data: { gatewayIpId: live[0].id },
        });
        this.logger.warn(
          `Prefix ${prefix.id}: address ${dead.id} is soft-deleted — re-pointed at live row ${live[0].id}`,
        );
      } else {
        await tx.ipAddress.updateMany({
          where: { id: dead.id },
          data: { deletedAt: null, interfaceId: null },
        });
        this.logger.warn(`Prefix ${prefix.id}: address ${dead.id} is soft-deleted with no live duplicate — restored`);
      }
    }
  }
}
