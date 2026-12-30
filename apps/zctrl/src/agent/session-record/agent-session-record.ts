import type { AgentSessionEvent, AgentSessionForwardArgs } from '@repo/agent-channel-server';
import { z } from 'zod';

import { agentSession } from '../../common/redis/redis-keys';
import type { RedisService } from '../../common/redis/redis.service';

export const AGENT_SESSION_RECORD_TTL_S = 86_400;
// a crash-looping agent retries every few seconds; the recent attempts are the signal, not the full history
export const AGENT_SESSION_ATTEMPTS_KEPT = 20;

const attemptSchema = z.object({
  atMs: z.number(),
  outcome: z.enum(['accepted', 'rejected']),
  reason: z.string().optional(),
});

const instanceViewSchema = z.object({
  connected: z.boolean(),
  // an instance that saw only rejected attempts never held a session, so it says nothing about a loss
  held: z.boolean(),
  // the latest open or close on this instance
  atMs: z.number(),
  peerIp: z.string().nullable(),
  attempts: z.array(attemptSchema),
});

export type AgentSessionAttempt = z.infer<typeof attemptSchema>;
type InstanceView = z.infer<typeof instanceViewSchema>;

export type AgentSessionStore = Pick<RedisService, 'hget' | 'hset' | 'hgetall'>;

export interface AgentSessionSummary {
  // false while any zone controller instance holds a session, or when no instance recorded one
  lost: boolean;
  // the latest close among the instances, when every recorded instance is closed
  lostAtMs: number | null;
  peerIp: string | null;
  attempts: AgentSessionAttempt[];
}

function parseView(raw: string | null | undefined): InstanceView | null {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = instanceViewSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function nextInstanceView(
  previous: InstanceView | null,
  event: AgentSessionEvent,
  connected: boolean,
  nowMs: number,
): InstanceView {
  const attempt: AgentSessionAttempt | null =
    event.kind === 'open'
      ? { atMs: nowMs, outcome: 'accepted' }
      : event.kind === 'rejected'
        ? { atMs: nowMs, outcome: 'rejected', ...(event.reason === undefined ? {} : { reason: event.reason }) }
        : null;
  const attempts = [...(previous?.attempts ?? []), ...(attempt === null ? [] : [attempt])].slice(
    -AGENT_SESSION_ATTEMPTS_KEPT,
  );
  if (event.kind === 'rejected') {
    return previous === null
      ? { connected: false, held: false, atMs: nowMs, peerIp: event.peerIp, attempts }
      : { ...previous, attempts };
  }
  return { connected, held: true, atMs: nowMs, peerIp: event.peerIp ?? previous?.peerIp ?? null, attempts };
}

export function summarizeAgentSessions(hash: Record<string, string>): AgentSessionSummary {
  const views = Object.values(hash)
    .map(parseView)
    .filter((view): view is InstanceView => view !== null);
  const attempts = views.flatMap((view) => view.attempts).sort((a, b) => a.atMs - b.atMs);
  const latest = views.reduce<InstanceView | null>(
    (acc, view) => (acc === null || view.atMs > acc.atMs ? view : acc),
    null,
  );
  const held = views.filter((view) => view.held);
  const lost = held.length > 0 && held.every((view) => !view.connected);
  return {
    lost,
    lostAtMs: lost ? Math.max(...held.map((view) => view.atMs)) : null,
    peerIp: latest?.peerIp ?? null,
    attempts,
  };
}

export async function readAgentSessions(
  store: Pick<RedisService, 'hgetall'>,
  deviceId: string,
): Promise<AgentSessionSummary> {
  return summarizeAgentSessions(await store.hgetall(agentSession(deviceId)));
}

type HashReader = Pick<RedisService, 'hgetall'>;

function isHashReader(cache: Partial<HashReader>): cache is HashReader {
  return typeof cache.hgetall === 'function';
}

// null when the injected cache cannot read hashes, which leaves the handoff wait at its hard cap
export function agentLossReaderFrom(
  cache: Partial<HashReader>,
): ((deviceId: string) => Promise<AgentSessionSummary>) | null {
  return isHashReader(cache) ? (deviceId) => readAgentSessions(cache, deviceId) : null;
}

// the connection check runs after the gateway's register or unregister, so it already counts this session
export function buildAgentSessionRecorder(
  store: AgentSessionStore,
  instanceId: string,
  isConnected: (deviceId: string) => boolean,
  now: () => number = Date.now,
): (event: AgentSessionEvent) => Promise<void> {
  return async (event) => {
    const key = agentSession(event.deviceId);
    const previous = parseView(await store.hget(key, instanceId));
    const view = nextInstanceView(previous, event, isConnected(event.deviceId), now());
    await store.hset(key, { [instanceId]: JSON.stringify(view) }, AGENT_SESSION_RECORD_TTL_S);
  };
}

export type AgentSessionForward = (args: AgentSessionForwardArgs) => Promise<boolean>;

// an agent whose handshake is refused retries every few seconds; one refusal per window tells the hub enough
export const AGENT_SESSION_REJECT_FORWARD_INTERVAL_MS = 60_000;
const REJECT_THROTTLE_PRUNE_SIZE = 10_000;

export function buildAgentSessionForwarder(
  forward: AgentSessionForward,
  instanceId: string,
  now: () => number = Date.now,
): (event: AgentSessionEvent) => Promise<void> {
  const lastRejectForwardedAt = new Map<string, number>();
  return async (event) => {
    const atMs = now();
    if (event.kind === 'rejected') {
      const last = lastRejectForwardedAt.get(event.deviceId);
      if (last !== undefined && atMs - last < AGENT_SESSION_REJECT_FORWARD_INTERVAL_MS) return;
      if (lastRejectForwardedAt.size >= REJECT_THROTTLE_PRUNE_SIZE) {
        for (const [deviceId, at] of lastRejectForwardedAt) {
          if (atMs - at >= AGENT_SESSION_REJECT_FORWARD_INTERVAL_MS) lastRejectForwardedAt.delete(deviceId);
        }
      }
      lastRejectForwardedAt.set(event.deviceId, atMs);
    }
    await forward({
      device_id: event.deviceId,
      zctrl_instance_id: instanceId,
      kind: event.kind,
      peer_ip: event.peerIp,
      boot_id: event.bootId,
      plan_id: event.planId,
      reason: event.reason ?? null,
      atMs,
    });
  };
}
