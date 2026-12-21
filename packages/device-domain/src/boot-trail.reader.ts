import {
  type BootExpected,
  type BootTrail,
  ChainHitValueSchema,
  type DeviceBootTrail,
  DiscoveryFetchValueSchema,
  EMPTY_BOOT_HANDOFF,
  IpxeGiveUpValueSchema,
  MarkerAtValueSchema,
  PxeDecisionHashSchema,
} from '@repo/api-client';
import { JobType, type LifecycleJobPhase, ServerLifecycleStatus } from '@repo/database';
import { TERMINAL_PHASES } from '@repo/lifecycle';
import { canonicalMac, type DataMacTier, getErrorMessage, isRecord, pickDataInterface } from '@repo/utils';
import type { z } from 'zod';
import { deviceRedisKeys } from './redis-keys';

export const NETWORK_BOOT_JOB_TYPES = [JobType.Provision, JobType.Reprovision, JobType.Deprovision, JobType.Enrichment];

export const UNREADABLE = (readError: string): BootTrail => ({
  pxe: null,
  chainReached: null,
  chainAtMs: null,
  chainDeviceMismatch: false,
  readError,
  handoff: EMPTY_BOOT_HANDOFF,
});

// Pick<Redis, 'pipeline'> still demands the full ChainableCommander; this names only the three commands the reader issues
export interface MarkerPipeline {
  hgetall(key: string): MarkerPipeline;
  get(key: string): MarkerPipeline;
  exists(key: string): MarkerPipeline;
  exec(): Promise<Array<[Error | null, unknown]> | null>;
}

export interface MarkerRedis {
  pipeline(): MarkerPipeline;
}

export interface BootTrailInterfaceRow {
  name: string;
  macAddress: string | null;
  mgmtOnly: boolean;
  ipAddresses: Array<{ address: string }>;
}

// the two reads the trail needs, named so a spec fake stays cast-free; PrismaClient satisfies both
export interface BootTrailPrisma {
  interface: {
    findMany(args: {
      where: { deviceId: string; deletedAt: null };
      orderBy: { name: 'asc' };
      select: {
        name: true;
        macAddress: true;
        mgmtOnly: true;
        ipAddresses: { where: { deletedAt: null }; select: { address: true } };
      };
    }): Promise<BootTrailInterfaceRow[]>;
  };
  lifecycleJob: {
    findFirst(args: {
      where: { deviceId: string; jobType: { in: JobType[] }; phase: { notIn: LifecycleJobPhase[] } };
      orderBy: { createdAt: 'desc' };
      select: { createdAt: true };
    }): Promise<{ createdAt: Date } | null>;
  };
}

export interface BootTrailInput {
  deviceId: string;
  zoneId: string | null;
  lifecycleStatus: ServerLifecycleStatus | null;
  statusChangedAt: Date | null;
}

/** A MAC the machine may have PXE-booted from when no Device row names its interfaces. */
export interface BootTrailCandidate {
  mac: string;
  // 'address' when the discovery record shows the MAC leased an address, 'name-order' for a MAC the caller supplied
  source: DataMacTier;
}

export interface CandidateBootTrail {
  pxeMac: string | null;
  pxeMacSource: DeviceBootTrail['pxeMacSource'];
  candidateMacs: string[];
  trail: BootTrail;
  bootExpected: BootExpected;
  readAt: string;
}

// a chain value that does not parse still proves the hit; only its time and device are unknown
export function parseChainHit(raw: string) {
  return parseMarker(ChainHitValueSchema, raw);
}

function parseMarker<T extends z.ZodTypeAny>(schema: T, raw: unknown): z.infer<T> | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function execAll(pipeline: MarkerPipeline): Promise<unknown[]> {
  const results = await pipeline.exec();
  if (results === null) throw new Error('pipeline returned no results');
  return results.map(([error, value]) => {
    if (error) throw error;
    return value;
  });
}

export async function bootExpected(
  prisma: Pick<BootTrailPrisma, 'lifecycleJob'>,
  { deviceId, lifecycleStatus, statusChangedAt }: Omit<BootTrailInput, 'zoneId'>,
): Promise<BootExpected> {
  // raw read on purpose: the caller's device pin scoped the device, and the job row's organizationId is the requester, not the supplier
  const job = await prisma.lifecycleJob.findFirst({
    where: { deviceId, jobType: { in: NETWORK_BOOT_JOB_TYPES }, phase: { notIn: [...TERMINAL_PHASES] } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  if (job) return { expected: true, since: job.createdAt.toISOString(), reason: 'active-job' };
  if (lifecycleStatus === ServerLifecycleStatus.PROVISIONING && statusChangedAt !== null) {
    return { expected: true, since: statusChangedAt.toISOString(), reason: 'provisioning-status' };
  }
  return { expected: false, since: null, reason: 'none' };
}

interface Candidate {
  name: string;
  mac: string;
  tier: DataMacTier;
}

type PxeMacSource = NonNullable<DeviceBootTrail['pxeMacSource']>;

// the addressed interface leads, then the rest in name order, so the tier of the head is the tier of the choice
function orderCandidates(rows: BootTrailInterfaceRow[]): Candidate[] {
  const withMac = rows.flatMap((row) => {
    const mac = row.macAddress === null ? null : canonicalMac(row.macAddress);
    return mac === null || row.mgmtOnly ? [] : [{ row, mac }];
  });
  const head = pickDataInterface(withMac.map((c) => c.row));
  if (head === undefined) return [];
  const ordered = [...withMac.filter((c) => c.row === head.iface), ...withMac.filter((c) => c.row !== head.iface)];
  return ordered.map((c, i) => ({ name: c.row.name, mac: c.mac, tier: i === 0 ? head.tier : 'name-order' }));
}

function chosen(pick: Candidate, candidates: Candidate[], source: PxeMacSource = pick.tier) {
  return {
    pxeMac: pick.mac,
    pxeInterface: pick.name,
    pxeMacSource: source,
    candidateMacs: candidates.filter((c) => c !== pick).map((c) => c.mac),
  };
}

// an addressed candidate leads, the caller's order breaks ties, and a MAC named twice keeps its first source
function orderBareCandidates(candidates: BootTrailCandidate[]): BootTrailCandidate[] {
  const byMac = new Map<string, BootTrailCandidate>();
  for (const candidate of candidates) {
    const mac = canonicalMac(candidate.mac);
    if (mac !== null && !byMac.has(mac)) byMac.set(mac, { mac, source: candidate.source });
  }
  const ordered = [...byMac.values()];
  return [...ordered.filter((c) => c.source === 'address'), ...ordered.filter((c) => c.source !== 'address')];
}

export class BootTrailReader {
  constructor(
    private readonly redis: MarkerRedis,
    private readonly prisma: BootTrailPrisma,
  ) {}

  async read(input: BootTrailInput): Promise<DeviceBootTrail> {
    const { deviceId, zoneId } = input;
    const readAt = new Date().toISOString();
    const rows = await this.prisma.interface.findMany({
      where: { deviceId, deletedAt: null },
      orderBy: { name: 'asc' },
      select: {
        name: true,
        macAddress: true,
        mgmtOnly: true,
        ipAddresses: { where: { deletedAt: null }, select: { address: true } },
      },
    });
    const candidates = orderCandidates(rows);
    const expected = await bootExpected(this.prisma, input);
    const first = candidates[0];

    if (first === undefined) {
      return {
        deviceId,
        pxeMac: null,
        pxeInterface: null,
        pxeMacSource: null,
        candidateMacs: [],
        zoneId: null,
        trail: UNREADABLE('no data interface with a MAC'),
        bootExpected: expected,
        readAt,
      };
    }

    if (zoneId === null) {
      return {
        deviceId,
        ...chosen(first, candidates),
        zoneId,
        trail: UNREADABLE('device is not assigned to a zone'),
        bootExpected: expected,
        readAt,
      };
    }

    const marked = await this.firstWithMarker(zoneId, candidates);
    const pick = marked === null ? chosen(first, candidates) : chosen(marked, candidates, 'marker');
    const trail = await this.readMarkersFor(zoneId, pick.pxeMac, deviceId);
    return { deviceId, ...pick, zoneId, trail, bootExpected: expected, readAt };
  }

  /** The trail for a machine with no Device row: the candidates come from the caller and the boot expectation is theirs to state. */
  async readForCandidates(
    zoneId: string,
    candidates: BootTrailCandidate[],
    expected: BootExpected,
  ): Promise<CandidateBootTrail> {
    const readAt = new Date().toISOString();
    const ordered = orderBareCandidates(candidates);
    const first = ordered[0];
    if (first === undefined) {
      return {
        pxeMac: null,
        pxeMacSource: null,
        candidateMacs: [],
        trail: UNREADABLE('no candidate MAC'),
        bootExpected: expected,
        readAt,
      };
    }
    const marked = await this.firstWithMarker(zoneId, ordered);
    const pick = marked ?? first;
    return {
      pxeMac: pick.mac,
      pxeMacSource: marked === null ? pick.source : 'marker',
      candidateMacs: ordered.filter((c) => c !== pick).map((c) => c.mac),
      trail: await this.readMarkersFor(zoneId, pick.mac, null),
      bootExpected: expected,
      readAt,
    };
  }

  // one round trip for every candidate; a recorded boot outranks an address, which outranks name order
  private async firstWithMarker<T extends { mac: string }>(zoneId: string, candidates: T[]): Promise<T | null> {
    try {
      const pipeline = this.redis.pipeline();
      for (const c of candidates) {
        pipeline
          .exists(deviceRedisKeys.dhcpPxeDecision(zoneId, c.mac))
          .exists(deviceRedisKeys.ipxeChainHit(zoneId, c.mac));
      }
      const results = await pipeline.exec();
      if (results === null) return null;
      for (const [i, c] of candidates.entries()) {
        const [pxe, chain] = [results[2 * i], results[2 * i + 1]];
        if (pxe?.[1] === 1 || chain?.[1] === 1) return c;
      }
      return null;
    } catch {
      // the tier decides and readMarkersFor reports the same outage as readError; a probe failure never fails the read
      return null;
    }
  }

  /** Every marker the zone controller writes for one MAC; a null device id skips the device-identity check and reads the ISO marker under the device the chain marker names. */
  async readMarkersFor(zoneId: string, mac: string, deviceId: string | null): Promise<BootTrail> {
    try {
      const first = this.redis
        .pipeline()
        .hgetall(deviceRedisKeys.dhcpPxeDecision(zoneId, mac))
        .get(deviceRedisKeys.ipxeChainHit(zoneId, mac))
        .exists(deviceRedisKeys.discoveryPendingFor(zoneId, mac))
        .get(deviceRedisKeys.ipxeGiveUp(zoneId, mac))
        .get(deviceRedisKeys.discoveryFetch(zoneId, mac))
        .get(deviceRedisKeys.liveSession(zoneId, mac));
      if (deviceId !== null) first.get(deviceRedisKeys.discoveryIso(zoneId, deviceId));
      const [pxeRaw, chainRaw, pendingRaw, giveUpRaw, fetchRaw, sessionRaw, isoRaw] = await execAll(first);

      const pxeParsed = PxeDecisionHashSchema.safeParse(pxeRaw);
      // hgetall answers {} for a missing key; a hash with fields this hub cannot parse is a zone controller it cannot read, not silence
      if (!pxeParsed.success && isRecord(pxeRaw) && Object.keys(pxeRaw).length > 0) {
        const issues = pxeParsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
        return UNREADABLE(`pxe decision hash did not parse: ${issues}`);
      }
      const pxe = pxeParsed.success ? { outcome: pxeParsed.data.outcome, atMs: Number(pxeParsed.data.at) } : null;

      const chainExists = typeof chainRaw === 'string';
      const chainHit = chainExists ? parseChainHit(chainRaw) : null;
      const pending = pendingRaw === 1;

      // the ISO marker keys on the device the zone controller matched and the contact marker on the address it rendered, so both wait for the chain marker
      const isoDeviceId = deviceId === null ? (chainHit?.deviceId ?? null) : null;
      const kernelIp = chainHit?.kernelIp ?? null;
      let secondIso: unknown = isoRaw;
      let contactRaw: unknown = null;
      if (isoDeviceId !== null || kernelIp !== null) {
        const second = this.redis.pipeline();
        if (isoDeviceId !== null) second.get(deviceRedisKeys.discoveryIso(zoneId, isoDeviceId));
        if (kernelIp !== null) second.get(deviceRedisKeys.liveContact(zoneId, kernelIp));
        const values = await execAll(second);
        if (isoDeviceId !== null) secondIso = values.shift();
        if (kernelIp !== null) contactRaw = values.shift();
      }

      return {
        pxe,
        chainReached: chainExists || pending,
        chainAtMs: chainHit?.atMs ?? null,
        chainDeviceMismatch:
          deviceId !== null && chainHit !== null && chainHit.deviceId !== null && chainHit.deviceId !== deviceId,
        readError: null,
        handoff: {
          flavor: chainHit?.flavor ?? null,
          flavorReason: chainHit?.flavorReason ?? null,
          kernelNetwork: chainHit?.kernelNetwork ?? null,
          kernelIp,
          imagesFetchedAt: parseMarker(DiscoveryFetchValueSchema, fetchRaw)?.atMs ?? null,
          isoFetchedAt: parseMarker(MarkerAtValueSchema, secondIso)?.atMs ?? null,
          // kernel address contact wins; the agent session covers a live os that never reached the zone controller from it
          liveContactAt:
            parseMarker(MarkerAtValueSchema, contactRaw)?.atMs ??
            parseMarker(MarkerAtValueSchema, sessionRaw)?.atMs ??
            null,
          chainGaveUpAt: parseMarker(IpxeGiveUpValueSchema, giveUpRaw)?.atMs ?? null,
        },
      };
    } catch (error) {
      return UNREADABLE(getErrorMessage(error));
    }
  }
}
