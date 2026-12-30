import { BOOT_CODE, trailFindings, type TrailPxeOutcome } from '@repo/utils';
import type { z } from 'zod';

import { getBullmqConfig } from '../bullmq/bullmq.config';
import { getErrorMessage } from '../common/error-utils';
import {
  dhcpClientLeaseMarkerSchema,
  dhcpPxeDecisionHashSchema,
  discoveryFetchMarkerSchema,
  discoveryIsoMarkerSchema,
  ipxeChainMarkerSchema,
  ipxeGiveupMarkerSchema,
  liveContactMarkerSchema,
  liveSessionMarkerSchema,
  type DhcpClientLeaseMarker,
  type DiscoveryFetchMarker,
  type DiscoveryIsoMarker,
  type IpxeChainMarker,
  type IpxeGiveupMarker,
  type LiveContactMarker,
  type LiveSessionMarker,
} from '../common/redis/boot-markers.schema';
import { dhcpClientLease } from '../common/redis/redis-keys';
import type { RedisService } from '../common/redis/redis.service';
import type { PxeDecisionMode } from '../dhcp/pxe-decision';
import type { PlanReader } from '../saga-framework/plan-manager-holder';
import {
  dhcpPxeDecision,
  discoveryFetch,
  discoveryIso,
  ipxeChainHit,
  ipxeChainHitPattern,
  ipxeGiveup,
  liveContact,
  liveSession,
} from '../wire';

import type {
  HydraOsLiveDiagnosticCheck,
  HydraOsLiveReadinessDiagnostic,
  LiveCause,
} from './hydraos-live-readiness.service';

export type BootMarkerStore = Pick<RedisService, 'get' | 'hgetall' | 'scan'>;

export interface LiveCauseTarget {
  deviceId: string;
  planId: string;
}

// where the live OS was last seen without an agent; the wait hands it to the failure-time probes
export interface LiveAgentSilence {
  sinceMs: number;
  liveIp: string | null;
}

export interface LiveCauseDiagnosticFactoryLike {
  create(target: LiveCauseTarget, onSilence?: (silence: LiveAgentSilence | null) => void): HydraOsLiveDiagnosticCheck;
}

export interface LiveEvidence {
  mac: string | null;
  dhcp: { outcome: TrailPxeOutcome; atMs: number; mode: PxeDecisionMode | null } | null;
  chain: IpxeChainMarker | null;
  fetch: DiscoveryFetchMarker | null;
  iso: DiscoveryIsoMarker | null;
  contact: LiveContactMarker | null;
  giveup: IpxeGiveupMarker | null;
  // the latest non-pxe lease since the chain: the live OS asking for its address
  client: DhcpClientLeaseMarker | null;
  // a discovery agent session at the chain mac since the chain: the one contact a light image makes
  session: LiveSessionMarker | null;
}

export interface LiveCauseClock {
  sinceMs: number;
  nowMs: number;
}

export interface RecordedBoot {
  mac: string;
  marker: IpxeChainMarker;
}

export interface LiveEvidenceMemo {
  mac: string | null;
}

const CHAIN_KEY_PREFIX = ipxeChainHit('');

const at = (ms: number): string => new Date(ms).toISOString();

function unevaluated(detail: string, stage: LiveCause['stage'] = null): LiveCause {
  return { code: BOOT_CODE.unevaluated, stage, detail };
}

function servedImage(chain: IpxeChainMarker): string {
  const flavor = chain.flavor ?? 'discovery';
  switch (chain.flavorReason) {
    case 'server':
      return `the ${flavor} image the server's live OS setting names`;
    case 'commission':
      return `the ${flavor} image chosen at commission`;
    case 'zone':
      return `the ${flavor} image the zone's live OS setting names`;
    case 'platform':
      return `the ${flavor} image the platform live OS default names`;
    case 'single-flavor':
      return `the ${flavor} image, the only one this zone controller syncs`;
    case 'enrich-override':
      return `the ${flavor} image the enrich request named`;
    case 'tag':
      return `the ${flavor} image chosen by the device's tag`;
    case 'zone-tag':
      return `the ${flavor} image chosen by the zone's tag`;
    case 'placeholder':
      return `the ${flavor} image chosen because the hub had no record of the machine`;
    default:
      return `the ${flavor} image`;
  }
}

// the client marker separates a kernel that never asked for an address from one that got it and went silent
function dhcpKernelDetail(evidence: LiveEvidence, chain: IpxeChainMarker, fetch: DiscoveryFetchMarker): string {
  const booted = `the kernel booted with ip=dhcp (${chain.kernelNetwork}) after ${servedImage(chain)} was fetched at ${at(fetch.atMs)}`;
  if (evidence.client !== null) {
    return `${booted}; the live OS got ${evidence.client.ip} at ${at(evidence.client.at)} and never reached the zone controller`;
  }
  if (evidence.dhcp?.outcome === 'leased') {
    const mode = evidence.dhcp.mode === null ? '' : ` in ${evidence.dhcp.mode} mode`;
    return `${booted}; the zone controller leased iPXE${mode} at ${at(evidence.dhcp.atMs)} and saw no DHCP request from the live OS`;
  }
  return `${booted}, and the live OS never reached the zone controller`;
}

// a later fetch or contact means iPXE recovered from the give-up on a retry
function recoveredAfter(giveup: IpxeGiveupMarker, evidence: LiveEvidence): boolean {
  return [evidence.fetch, evidence.iso, evidence.contact, evidence.session].some(
    (marker) => marker !== null && marker.atMs > giveup.atMs,
  );
}

// a dhcp kernel has no rendered address, so its contact is keyed by the lease the live os took
function contactAddress(chain: IpxeChainMarker | null, client: DhcpClientLeaseMarker | null): string | null {
  return chain?.kernelIp ?? client?.ip ?? null;
}

// the plan's table, evaluated on the evidence the zone controller holds when the wait runs out
export function decideLiveCause(evidence: LiveEvidence, clock: LiveCauseClock): LiveCause {
  const { mac, dhcp, chain, fetch, iso, contact, giveup, client, session } = evidence;
  if (giveup !== null && !recoveredAfter(giveup, evidence)) {
    return {
      code: BOOT_CODE.imageDownloadFailed,
      stage: 'chain',
      detail: `iPXE gave up chainloading the boot script after ${giveup.attempts} attempts at ${at(giveup.atMs)}, and no image fetch followed`,
    };
  }
  if (session !== null) {
    return {
      code: BOOT_CODE.liveOsNeverReachedBridge,
      stage: 'agent',
      detail: `the live OS on ${mac ?? 'unknown'} opened a discovery agent session at ${at(session.atMs)} from ${session.peerIp ?? 'an unknown address'}, but no device agent session followed`,
    };
  }
  if (chain === null) {
    if (mac === null) {
      return unevaluated(
        'no boot script fetch is recorded for this device, so the zone controller cannot attribute its PXE requests',
        'chain',
      );
    }
    const [finding] = trailFindings({ pxe: dhcp, chainReached: false, chainAtMs: null, readError: null }, mac, {
      bootExpectedSinceMs: clock.sinceMs,
      graceMs: 0,
      nowMs: clock.nowMs,
    });
    if (finding !== undefined) return { code: finding.code, stage: 'chain', detail: finding.message };
    return unevaluated(
      `the zone controller answered the PXE request from ${mac} but the boot script was never fetched`,
      'chain',
    );
  }
  if (fetch === null) {
    return {
      code: BOOT_CODE.imageDownloadFailed,
      stage: 'chain',
      detail: `the boot script was served at ${at(chain.atMs)} but iPXE never fetched the kernel or the initrd`,
    };
  }
  if (iso === null && contact === null && chain.wantedFlavor === 'full' && chain.flavor === 'light') {
    return {
      code: BOOT_CODE.noFullImage,
      stage: 'chain',
      detail: `the live OS asks for the full image, but this zone controller syncs only the light image, which it served at ${at(chain.atMs)}`,
    };
  }
  if (iso === null && contact === null) {
    if (chain.kernelNetwork === 'dhcp-fallback' || chain.kernelNetwork === 'dhcp') {
      return { code: BOOT_CODE.liveOsNoNetwork, stage: 'network', detail: dhcpKernelDetail(evidence, chain, fetch) };
    }
    if (chain.kernelNetwork === 'static') {
      return {
        code: BOOT_CODE.liveOsNeverReachedBridge,
        stage: 'network',
        detail: `${servedImage(chain)} was fetched at ${at(fetch.atMs)} with the static address ${chain.kernelIp ?? 'unknown'}, and the live OS never reached the zone controller`,
      };
    }
    return unevaluated(
      'the images were fetched but the chain marker does not record how the kernel was networked',
      'network',
    );
  }
  if (iso === null) {
    return {
      code: BOOT_CODE.imageNeverFetched,
      stage: 'image',
      detail: `the live OS reached the zone controller at ${at(contact.atMs)} from ${contactAddress(chain, client) ?? 'unknown'} but never fetched the discovery image`,
    };
  }
  const reached =
    contact === null ? `fetched the ISO at ${at(iso.atMs)}` : `reached the zone controller at ${at(contact.atMs)}`;
  return {
    code: BOOT_CODE.liveOsNeverReachedBridge,
    stage: 'agent',
    detail: `the live OS ${reached} but no agent session followed`,
  };
}

// when the live OS last showed itself without an agent following; only a PXE-118 at the agent stage has one
export function agentSilentSinceMs(evidence: LiveEvidence, cause: LiveCause): number | null {
  if (cause.code !== BOOT_CODE.liveOsNeverReachedBridge || cause.stage !== 'agent') return null;
  if (evidence.session !== null) return evidence.session.atMs;
  const seen = [evidence.contact?.atMs, evidence.iso?.atMs].filter((atMs): atMs is number => atMs !== undefined);
  return seen.length === 0 ? null : Math.max(...seen);
}

export async function readJson<S extends z.ZodTypeAny>(
  store: BootMarkerStore,
  key: string,
  schema: S,
): Promise<z.infer<S> | null> {
  const raw = await store.get(key);
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

// the one scan of the chain markers; the live cause and the boot-watch reader both read boots through it
export async function listChainMarkers(store: BootMarkerStore): Promise<RecordedBoot[]> {
  const boots: RecordedBoot[] = [];
  for (const key of await store.scan(ipxeChainHitPattern())) {
    const marker = await readJson(store, key, ipxeChainMarkerSchema);
    if (marker !== null) boots.push({ mac: key.slice(CHAIN_KEY_PREFIX.length), marker });
  }
  return boots;
}

// zod infers optional fields under the zone controller's relaxed strictness, so the constraint names the
// optional shape
function since<T extends { atMs?: number }>(marker: T | null, atMs: number): T | null {
  return marker !== null && marker.atMs !== undefined && marker.atMs >= atMs ? marker : null;
}

async function readDhcp(store: BootMarkerStore, mac: string): Promise<LiveEvidence['dhcp']> {
  const hash = await store.hgetall(dhcpPxeDecision(mac));
  if (Object.keys(hash).length === 0) return null;
  const parsed = dhcpPxeDecisionHashSchema.safeParse(hash);
  if (!parsed.success) return null;
  return { outcome: parsed.data.outcome, atMs: Number(parsed.data.at), mode: parsed.data.mode ?? null };
}

async function readClientLease(
  store: BootMarkerStore,
  mac: string,
  sinceMs: number,
): Promise<DhcpClientLeaseMarker | null> {
  const marker = await readJson(store, dhcpClientLease(mac), dhcpClientLeaseMarkerSchema);
  return marker !== null && marker.at >= sinceMs ? marker : null;
}

// the chain marker names the device, so it is the one key that ties a mac to this plan's device
async function locateChain(
  store: BootMarkerStore,
  target: LiveCauseTarget,
  memo: LiveEvidenceMemo,
): Promise<{ mac: string; marker: IpxeChainMarker | null } | null> {
  if (memo.mac !== null) {
    return { mac: memo.mac, marker: await readJson(store, ipxeChainHit(memo.mac), ipxeChainMarkerSchema) };
  }
  let latest: RecordedBoot | null = null;
  for (const boot of await listChainMarkers(store)) {
    if (boot.marker.deviceId !== target.deviceId) continue;
    if (latest === null || boot.marker.atMs > latest.marker.atMs) latest = boot;
  }
  if (latest !== null) memo.mac = latest.mac;
  return latest;
}

export async function readLiveEvidence(
  store: BootMarkerStore,
  target: LiveCauseTarget,
  sinceMs: number,
  memo: LiveEvidenceMemo,
): Promise<LiveEvidence> {
  const located = await locateChain(store, target, memo);
  const mac = located?.mac ?? null;
  const latest = located?.marker ?? null;
  // a marker rendered for this plan counts whatever its age; any other must postdate the plan
  const chain = latest !== null && (latest.jobId === target.planId || latest.atMs >= sinceMs) ? latest : null;
  const after = chain?.atMs ?? sinceMs;
  const dhcp = mac === null ? null : await readDhcp(store, mac);
  const fetch =
    mac === null ? null : since(await readJson(store, discoveryFetch(mac), discoveryFetchMarkerSchema), after);
  const giveup = mac === null ? null : since(await readJson(store, ipxeGiveup(mac), ipxeGiveupMarkerSchema), after);
  const iso = since(await readJson(store, discoveryIso(target.deviceId), discoveryIsoMarkerSchema), after);
  const client = mac === null ? null : await readClientLease(store, mac, after);
  const contactIp = contactAddress(chain, client);
  const contact =
    contactIp === null ? null : since(await readJson(store, liveContact(contactIp), liveContactMarkerSchema), after);
  const session =
    mac === null || chain === null
      ? null
      : since(await readJson(store, liveSession(mac), liveSessionMarkerSchema), chain.atMs);
  return { mac, dhcp, chain, fetch, iso, contact, giveup, client, session };
}

export class LiveCauseDiagnosticFactory implements LiveCauseDiagnosticFactoryLike {
  constructor(
    private readonly store: BootMarkerStore | null,
    private readonly plans: () => PlanReader | null,
    private readonly now: () => number = Date.now,
    // 0 leaves every cause inconclusive until the wait runs out
    private readonly agentSilenceSeconds: () => number = () => getBullmqConfig().hydraOsLiveAgentSilenceSeconds,
  ) {}

  // only a live OS that stayed without an agent past the silence window fails the wait early; every other
  // cause decides once the wait has run out, because a slow boot looks the same until then
  create(target: LiveCauseTarget, onSilence?: (silence: LiveAgentSilence | null) => void): HydraOsLiveDiagnosticCheck {
    const memo: LiveEvidenceMemo = { mac: null };
    return async (): Promise<HydraOsLiveReadinessDiagnostic> => {
      const { cause, silentSinceMs, liveIp } = await this.diagnose(target, memo);
      onSilence?.(silentSinceMs === null ? null : { sinceMs: silentSinceMs, liveIp });
      const silenceMs = this.agentSilenceSeconds() * 1000;
      const decisive = silenceMs > 0 && silentSinceMs !== null && this.now() - silentSinceMs >= silenceMs;
      return decisive ? { ok: false, reason: cause } : { ok: false, inconclusive: true, reason: cause };
    };
  }

  private async diagnose(
    target: LiveCauseTarget,
    memo: LiveEvidenceMemo,
  ): Promise<{ cause: LiveCause; silentSinceMs: number | null; liveIp: string | null }> {
    const undecided = (cause: LiveCause) => ({ cause, silentSinceMs: null, liveIp: null });
    if (this.store === null) return undecided(unevaluated('the zone controller has no marker store bound'));
    let sinceMs: number;
    try {
      const plan = await this.plans()?.getPlan(target.planId);
      if (!plan) return undecided(unevaluated(`plan ${target.planId} could not be read`));
      sinceMs = (plan.started_at ?? plan.created_at) * 1000;
    } catch (error) {
      return undecided(unevaluated(`plan ${target.planId} could not be read (${getErrorMessage(error)})`));
    }
    try {
      const evidence = await readLiveEvidence(this.store, target, sinceMs, memo);
      const cause = decideLiveCause(evidence, { sinceMs, nowMs: this.now() });
      const liveIp = evidence.session?.peerIp ?? contactAddress(evidence.chain, evidence.client);
      return { cause, silentSinceMs: agentSilentSinceMs(evidence, cause), liveIp };
    } catch (error) {
      return undecided(unevaluated(`the boot markers could not be read (${getErrorMessage(error)})`));
    }
  }
}
