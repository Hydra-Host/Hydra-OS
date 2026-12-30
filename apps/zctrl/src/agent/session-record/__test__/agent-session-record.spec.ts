// Proves the per-instance session record says an agent is lost only when every instance that held a session saw it close.
import { describe, expect, it, vi } from 'vitest';

import {
  AGENT_SESSION_ATTEMPTS_KEPT,
  AGENT_SESSION_REJECT_FORWARD_INTERVAL_MS,
  buildAgentSessionForwarder,
  buildAgentSessionRecorder,
  summarizeAgentSessions,
  type AgentSessionForward,
  type AgentSessionStore,
} from '../agent-session-record';

function memoryStore(): AgentSessionStore & { hash: Map<string, Map<string, string>> } {
  const hash = new Map<string, Map<string, string>>();
  return {
    hash,
    hget: vi.fn(async (key: string, field: string) => hash.get(key)?.get(field) ?? null),
    hset: vi.fn(async (key: string, mapping: Record<string, string>) => {
      const fields = hash.get(key) ?? new Map<string, string>();
      for (const [field, value] of Object.entries(mapping)) fields.set(field, value);
      hash.set(key, fields);
      return Object.keys(mapping).length;
    }),
    hgetall: vi.fn(async (key: string) => Object.fromEntries(hash.get(key) ?? new Map())),
  };
}

function event(kind: 'open' | 'close' | 'rejected', reason?: string) {
  return { deviceId: 'dev-1', kind, peerIp: '10.0.1.60', bootId: null, planId: null, ...(reason ? { reason } : {}) };
}

describe('agent session record', () => {
  it('marks the agent lost at the close once the only instance that held it has no session left', async () => {
    const store = memoryStore();
    let connected = true;
    let now = 1_000;
    const record = buildAgentSessionRecorder(store, 'zc-a', () => connected, () => now);

    await record(event('open'));
    connected = false;
    now = 5_000;
    await record(event('close'));

    const summary = summarizeAgentSessions(await store.hgetall('agent:session:dev-1'));
    expect(summary).toMatchObject({ lost: true, lostAtMs: 5_000, peerIp: '10.0.1.60' });
    expect(summary.attempts).toEqual([{ atMs: 1_000, outcome: 'accepted' }]);
  });

  it('is not lost while another instance still holds a session', async () => {
    const store = memoryStore();
    await buildAgentSessionRecorder(store, 'zc-a', () => true, () => 1_000)(event('open'));
    await buildAgentSessionRecorder(store, 'zc-b', () => true, () => 1_100)(event('open'));
    await buildAgentSessionRecorder(store, 'zc-a', () => false, () => 2_000)(event('close'));

    expect(summarizeAgentSessions(await store.hgetall('agent:session:dev-1'))).toMatchObject({
      lost: false,
      lostAtMs: null,
    });
  });

  it('is not lost when a second session on the same instance outlives the closed one', async () => {
    const store = memoryStore();
    const record = buildAgentSessionRecorder(store, 'zc-a', () => true, () => 2_000);
    await record(event('open'));
    await record(event('close'));

    expect(summarizeAgentSessions(await store.hgetall('agent:session:dev-1')).lost).toBe(false);
  });

  it('counts rejected handshakes without treating an instance that never held a session as a loss', async () => {
    const store = memoryStore();
    await buildAgentSessionRecorder(store, 'zc-a', () => false, () => 1_000)(event('rejected', 'peer_mismatch'));

    const summary = summarizeAgentSessions(await store.hgetall('agent:session:dev-1'));
    expect(summary).toMatchObject({ lost: false, lostAtMs: null });
    expect(summary.attempts).toEqual([{ atMs: 1_000, outcome: 'rejected', reason: 'peer_mismatch' }]);
  });

  it('keeps the loss time when rejected attempts follow the close', async () => {
    const store = memoryStore();
    await buildAgentSessionRecorder(store, 'zc-a', () => true, () => 1_000)(event('open'));
    await buildAgentSessionRecorder(store, 'zc-a', () => false, () => 2_000)(event('close'));
    await buildAgentSessionRecorder(store, 'zc-a', () => false, () => 3_000)(event('rejected', 'device_mismatch'));

    expect(summarizeAgentSessions(await store.hgetall('agent:session:dev-1'))).toMatchObject({
      lost: true,
      lostAtMs: 2_000,
    });
  });

  it('keeps only the most recent attempts of a crash-looping agent', async () => {
    const store = memoryStore();
    for (let i = 0; i < AGENT_SESSION_ATTEMPTS_KEPT + 5; i += 1) {
      await buildAgentSessionRecorder(store, 'zc-a', () => false, () => i)(event('rejected', 'protocol_version'));
    }

    const { attempts } = summarizeAgentSessions(await store.hgetall('agent:session:dev-1'));
    expect(attempts).toHaveLength(AGENT_SESSION_ATTEMPTS_KEPT);
    expect(attempts[0]?.atMs).toBe(5);
  });

  it('ignores a field that does not parse', () => {
    expect(summarizeAgentSessions({ 'zc-a': 'not json', 'zc-b': '{"connected":1}' })).toEqual({
      lost: false,
      lostAtMs: null,
      peerIp: null,
      attempts: [],
    });
  });
});

describe('agent session forwarding to the hub', () => {
  it('forwards every open and close with the instance that saw it', async () => {
    const forward = vi.fn<AgentSessionForward>(async () => true);
    const send = buildAgentSessionForwarder(forward, 'zc-a', () => 5_000);

    await send(event('open'));
    await send(event('close'));
    await send(event('open'));

    expect(forward.mock.calls.map(([args]) => args.kind)).toEqual(['open', 'close', 'open']);
    expect(forward).toHaveBeenNthCalledWith(1, {
      device_id: 'dev-1',
      zctrl_instance_id: 'zc-a',
      kind: 'open',
      peer_ip: '10.0.1.60',
      boot_id: null,
      plan_id: null,
      reason: null,
      atMs: 5_000,
    });
  });

  it('forwards one refused handshake per device per window, so a retrying agent cannot flood the hub', async () => {
    let now = 0;
    const forward = vi.fn<AgentSessionForward>(async () => true);
    const send = buildAgentSessionForwarder(forward, 'zc-a', () => now);

    await send(event('rejected', 'peer_mismatch'));
    now = AGENT_SESSION_REJECT_FORWARD_INTERVAL_MS - 1;
    await send(event('rejected', 'peer_mismatch'));
    await send({ ...event('rejected', 'peer_mismatch'), deviceId: 'dev-2' });
    now = AGENT_SESSION_REJECT_FORWARD_INTERVAL_MS;
    await send(event('rejected', 'peer_mismatch'));

    expect(forward.mock.calls.map(([args]) => [args.device_id, args.atMs])).toEqual([
      ['dev-1', 0],
      ['dev-2', AGENT_SESSION_REJECT_FORWARD_INTERVAL_MS - 1],
      ['dev-1', AGENT_SESSION_REJECT_FORWARD_INTERVAL_MS],
    ]);
    expect(forward.mock.calls[0]?.[0]?.reason).toBe('peer_mismatch');
  });
});
