import {
  classifyRedfishStatus,
  isTlsCertVerificationError,
  redfishTlsVerificationFailureHint,
  simRedfishOrigin,
  type MonitoringTierTracker,
  type SimRedfishConfig,
} from '@repo/monitoring-common';
import { isRecord } from '@repo/utils';
import { Agent, fetch, type Dispatcher, type RequestInit, type Response } from 'undici';

import { logDebug, logWarning } from '../logger';
import type { BmcCredentials, ZctrlProxyClient } from '../zctrl/zctrl-proxy.client';

import type { RedfishProbeClient } from './device-sensors/device-sensors.types';

// a backstop at the probe timeout setting's ceiling; the per-probe deadline the zone or env sets is what governs
const REQUEST_TIMEOUT_MS = 120_000;

const MAX_REDIRECTS = 5;

const UNANSWERED_PROBE_LIMIT = 3;
const PRUNE_INTERVAL_MS = 60_000;

// Sushy gives every socket the same display name, but each sensor has its own MemberId.
function normalizeSimThermal(body: unknown): unknown {
  if (!isRecord(body) || !Array.isArray(body.Temperatures)) return body;
  return {
    ...body,
    Temperatures: body.Temperatures.map((sensor: unknown) => {
      if (!isRecord(sensor)) return sensor;
      if (
        sensor.Name === 'CPU Temp' &&
        sensor.PhysicalContext === 'CPU' &&
        typeof sensor.MemberId === 'string' &&
        /^\d+$/.test(sensor.MemberId)
      ) {
        return { ...sensor, Name: `CPU${sensor.MemberId} Temp` };
      }
      if (sensor.Name === 'Chassis Intake Temp') return { ...sensor, Name: 'Chassis Inlet Temp' };
      return sensor;
    }),
  };
}

function redirectTarget(res: Response, from: URL): URL | null {
  const location = res.headers.get('location');
  if (res.status < 300 || res.status >= 400 || location === null || !URL.canParse(location, from)) return null;
  return new URL(location, from);
}

// off by default since bmc certs are self-signed; REDFISH_TLS_VERIFY=true keeps the zone controller's switch
// for a ca-trusted fleet
export function buildBmcDispatcher(tlsVerify: boolean): Dispatcher {
  return new Agent({ connect: { rejectUnauthorized: tlsVerify } });
}

// Credentials rarely change, so an entry stays until the bmc rejects it (refresh) or the zone controller reports a change
// to the device through its secrets_rev.
export class BmcCredentialCache {
  private readonly entries = new Map<string, { creds: Promise<BmcCredentials | null>; rev: number | undefined }>();
  private prunedAt = 0;

  constructor(
    private readonly proxy: Pick<ZctrlProxyClient, 'bmcCredentials'>,
    private readonly targets: { has(deviceId: string): boolean; secretsRevOf(deviceId: string): number | undefined },
    private readonly now: () => number = () => Date.now(),
  ) {}

  get(deviceId: string): Promise<BmcCredentials | null> {
    this.pruneDeparted();
    const entry = this.entries.get(deviceId);
    if (entry !== undefined && entry.rev === this.targets.secretsRevOf(deviceId)) return entry.creds;
    return this.load(deviceId, false);
  }

  refresh(deviceId: string): Promise<BmcCredentials | null> {
    return this.load(deviceId, true);
  }

  // the promise is cached so a scrape's parallel probes share one zone controller lookup; misses are not kept.
  private load(deviceId: string, refresh: boolean): Promise<BmcCredentials | null> {
    const creds = this.proxy.bmcCredentials(deviceId, refresh);
    this.entries.set(deviceId, { creds, rev: this.targets.secretsRevOf(deviceId) });
    void creds.then((resolved) => {
      if (resolved === null && this.entries.get(deviceId)?.creds === creds) this.entries.delete(deviceId);
    });
    return creds;
  }

  // a device the zone controller stopped pushing is never read again, so its secret would otherwise stay resident
  private pruneDeparted(): void {
    const now = this.now();
    if (now - this.prunedAt < PRUNE_INTERVAL_MS) return;
    this.prunedAt = now;
    for (const id of this.entries.keys()) if (!this.targets.has(id)) this.entries.delete(id);
  }
}

interface BmcResponse {
  readonly status: number;
  readonly json: unknown;
}

export class DirectRedfishProbeClient implements RedfishProbeClient {
  authRejected = false;
  // keyed by device: a scrape's client serves one device, the discovery client serves them all
  private readonly rejected = new Set<string>();
  // probes that hit the scrape deadline before the bmc answered any probe of this scrape
  private readonly unanswered = new Map<string, number>();
  private readonly answered = new Set<string>();
  // one zone controller refresh per scrape, shared by the probes that were in flight when the bmc first said no
  private readonly refreshed = new Map<string, Promise<BmcCredentials | null>>();

  constructor(
    private readonly creds: BmcCredentialCache,
    private readonly tiers: MonitoringTierTracker,
    // required, so no client can fall back to unverified tls behind REDFISH_TLS_VERIFY=true
    private readonly dispatcher: Dispatcher,
    private readonly simRedfish?: SimRedfishConfig,
  ) {}

  resetAuth(deviceId?: string): void {
    if (deviceId === undefined) {
      this.authRejected = false;
      this.rejected.clear();
      this.refreshed.clear();
      this.unanswered.clear();
      this.answered.clear();
      return;
    }
    this.rejected.delete(deviceId);
    this.refreshed.delete(deviceId);
    this.unanswered.delete(deviceId);
    this.answered.delete(deviceId);
  }

  // callers thread the device id as jobId; the BMC address and creds come from the cache instead.
  async get(
    _bmcIp: string,
    path: string,
    opts: { username: string; password: string; jobId?: string; signal?: AbortSignal; simThermal?: boolean },
  ): Promise<Record<string, unknown> | null> {
    // every further request with rejected creds is a failed login the bmc counts toward a lockout
    const deviceId = opts.jobId ?? '';
    if (this.rejected.has(deviceId)) return null;
    // a bmc that let this many probes run out their deadline unanswered will not answer the rest of the plan
    if ((this.unanswered.get(deviceId) ?? 0) >= UNANSWERED_PROBE_LIMIT) return null;
    if (!path.startsWith('/')) {
      logDebug('redfish path from the bmc is not absolute, skipped', {
        appClassName: 'DirectRedfishProbeClient',
        jobId: deviceId,
      });
      return null;
    }
    let creds = await this.creds.get(deviceId);
    if (creds === null) return null;
    let res = await this.request(creds, path, opts.signal, opts.simThermal === true);
    if (res !== null && classifyRedfishStatus(res.status) === 'auth_reject') {
      const refreshed = this.refreshed.get(deviceId) ?? this.creds.refresh(deviceId);
      this.refreshed.set(deviceId, refreshed);
      creds = await refreshed;
      if (creds === null || this.rejected.has(deviceId)) return null;
      res = await this.request(creds, path, opts.signal, opts.simThermal === true);
    }

    if (res === null) {
      if (opts.signal?.aborted !== true) {
        this.tiers.record(deviceId, 'unreachable', Date.now());
      } else if (!this.answered.has(deviceId)) {
        // a deadline on one slow endpoint of a live bmc says nothing about it, but a scrape the bmc never
        // answered is an outage; it counts once, so demotion still takes several silent scrapes
        const count = (this.unanswered.get(deviceId) ?? 0) + 1;
        this.unanswered.set(deviceId, count);
        if (count === 1) this.tiers.record(deviceId, 'unreachable', Date.now());
      }
      return null;
    }
    this.answered.add(deviceId);
    const outcome = classifyRedfishStatus(res.status);
    this.tiers.record(deviceId, outcome, Date.now());
    // sticky until resetAuth(): one rejection condemns the scrape.
    if (outcome === 'auth_reject') {
      this.authRejected = true;
      this.rejected.add(deviceId);
    }
    if (res.status < 200 || res.status >= 300) return null;
    if (!isRecord(res.json) || Object.keys(res.json).length === 0) return null;
    return res.json;
  }

  private async request(
    creds: BmcCredentials,
    path: string,
    signal?: AbortSignal,
    simThermal = false,
  ): Promise<BmcResponse | null> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const simOrigin = this.simRedfish ? simRedfishOrigin(creds.bmcIp, this.simRedfish) : undefined;
    const origin = simOrigin ?? `https://${creds.bmcIp}`;
    try {
      let url = new URL(`${origin}${path}`);
      const init: RequestInit = {
        headers: {
          accept: 'application/json',
          authorization: `Basic ${Buffer.from(`${creds.username}:${creds.password}`, 'utf8').toString('base64')}`,
        },
        dispatcher: this.dispatcher,
        redirect: simOrigin ? 'error' : 'manual',
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      };
      let res = await fetch(url, init);
      for (let hop = 0; hop < MAX_REDIRECTS; hop += 1) {
        const next = redirectTarget(res, url);
        if (next === null || next.origin !== url.origin) break;
        await res.body?.cancel();
        url = next;
        res = await fetch(url, init);
      }
      const refused = redirectTarget(res, url);
      if (refused !== null) {
        const reason =
          refused.origin === url.origin
            ? `gave up after ${MAX_REDIRECTS} redirects`
            : `redirect to ${refused.origin} not followed`;
        logDebug(`redfish ${path} on ${creds.bmcIp}: ${reason}`, { appClassName: 'DirectRedfishProbeClient' });
      }
      let json: unknown = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      if (simOrigin && simThermal) json = normalizeSimThermal(json);
      return { status: res.status, json };
    } catch (error) {
      // the zone controller relay used to log these; without it a dead bmc and a tls or dns failure look the same
      if (isTlsCertVerificationError(error)) {
        logWarning(`redfish ${path}: ${redfishTlsVerificationFailureHint(creds.bmcIp)}`, {
          appClassName: 'DirectRedfishProbeClient',
        });
      } else {
        logDebug(
          `redfish ${path} on ${creds.bmcIp} failed: ${error instanceof Error ? error.message : String(error)}`,
          {
            appClassName: 'DirectRedfishProbeClient',
          },
        );
      }
      return null;
    }
  }
}
