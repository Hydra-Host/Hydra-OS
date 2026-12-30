import { describe, expect, it, vi } from 'vitest';

import type { IpxeChainMarker } from '../../common/redis/boot-markers.schema';
import type { LifecyclePlan } from '../../saga-framework/plan.types';
import { JobStatus } from '../../saga-framework/state.types';
import {
  decideLiveCause,
  LiveCauseDiagnosticFactory,
  readLiveEvidence,
  type BootMarkerStore,
  type LiveEvidence,
} from '../live-cause.diagnostic';

const DEVICE = 'dev-1';
const PLAN = 'plan-1';
const MAC = '00:11:22:33:44:55';
const SINCE_MS = 1_000_000;
const NOW_MS = SINCE_MS + 1_800_000;

function chain(overrides: Partial<IpxeChainMarker> = {}): IpxeChainMarker {
  return {
    atMs: SINCE_MS + 60_000,
    deviceId: DEVICE,
    flavor: 'full',
    flavorReason: 'placeholder',
    kernelNetwork: 'dhcp-fallback',
    kernelIp: null,
    casperParams: 0,
    jobId: null,
    ...overrides,
  };
}

function evidence(overrides: Partial<LiveEvidence> = {}): LiveEvidence {
  return {
    mac: MAC,
    dhcp: null,
    chain: null,
    fetch: null,
    iso: null,
    contact: null,
    giveup: null,
    client: null,
    session: null,
    ...overrides,
  };
}

const clock = { sinceMs: SINCE_MS, nowMs: NOW_MS };

describe('decideLiveCause', () => {
  it('names PXE-117 at the network stage for the incident: chain fetched, dhcp fallback, no iso, no contact', () => {
    const cause = decideLiveCause(
      evidence({ chain: chain(), fetch: { atMs: SINCE_MS + 70_000, file: 'initrd.img' } }),
      clock,
    );

    expect(cause.code).toBe('PXE-117');
    expect(cause.stage).toBe('network');
    expect(cause.detail).toContain('ip=dhcp (dhcp-fallback)');
    expect(cause.detail).toContain('the hub had no record');
  });

  it('names PXE-117 for a plain dhcp kernel network too', () => {
    const cause = decideLiveCause(
      evidence({
        chain: chain({ kernelNetwork: 'dhcp', flavorReason: 'tag', flavor: 'light' }),
        fetch: { atMs: SINCE_MS + 70_000, file: 'vmlinuz' },
      }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-117', stage: 'network' });
    expect(cause.detail).toContain("the light image chosen by the device's tag");
  });

  it('names the zone tag as what chose the image', () => {
    const cause = decideLiveCause(
      evidence({
        chain: chain({ kernelNetwork: 'dhcp', flavorReason: 'zone-tag', flavor: 'light' }),
        fetch: { atMs: SINCE_MS + 70_000, file: 'vmlinuz' },
      }),
      clock,
    );

    expect(cause.detail).toContain("the light image chosen by the zone's tag");
  });

  it("names the zone's live OS setting as what chose the image", () => {
    const cause = decideLiveCause(
      evidence({
        chain: chain({ kernelNetwork: 'dhcp', flavorReason: 'zone', flavor: 'light' }),
        fetch: { atMs: SINCE_MS + 70_000, file: 'vmlinuz' },
      }),
      clock,
    );

    expect(cause.detail).toContain("the light image the zone's live OS setting names");
  });

  it('names PXE-113 when the live OS asked for the full image the zone controller does not sync', () => {
    const cause = decideLiveCause(
      evidence({
        chain: chain({ kernelNetwork: 'dhcp', flavor: 'light', flavorReason: 'single-flavor', wantedFlavor: 'full' }),
        fetch: { atMs: SINCE_MS + 70_000, file: 'vmlinuz' },
      }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-113', stage: 'chain' });
    expect(cause.detail).toContain('asks for the full image');
  });

  it('says the zone controller leased iPXE and saw no live-OS request when no client lease followed the chain', () => {
    const cause = decideLiveCause(
      evidence({
        dhcp: { outcome: 'leased', atMs: SINCE_MS + 30_000, mode: 'AUTHORITATIVE' },
        chain: chain(),
        fetch: { atMs: SINCE_MS + 70_000, file: 'initrd.img' },
      }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-117', stage: 'network' });
    expect(cause.detail).toContain(
      'the zone controller leased iPXE in AUTHORITATIVE mode at 1970-01-01T00:17:10.000Z and saw no DHCP request from the live OS',
    );
  });

  it('says what address the live OS got when a client lease followed the chain and nothing else did', () => {
    const cause = decideLiveCause(
      evidence({
        dhcp: { outcome: 'leased', atMs: SINCE_MS + 30_000, mode: 'AUTHORITATIVE' },
        chain: chain(),
        fetch: { atMs: SINCE_MS + 70_000, file: 'initrd.img' },
        client: { at: SINCE_MS + 80_000, outcome: 'leased', mode: 'AUTHORITATIVE', ip: '10.0.0.44' },
      }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-117', stage: 'network' });
    expect(cause.detail).toContain(
      'the live OS got 10.0.0.44 at 1970-01-01T00:18:00.000Z and never reached the zone controller',
    );
    expect(cause.detail).not.toContain('saw no DHCP request');
  });

  it('names PXE-118 at the network stage when a static kernel never reached the zone controller', () => {
    const cause = decideLiveCause(
      evidence({
        chain: chain({ kernelNetwork: 'static', kernelIp: '10.20.30.40', casperParams: 2, flavorReason: 'default' }),
        fetch: { atMs: SINCE_MS + 70_000, file: 'initrd.img' },
      }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-118', stage: 'network' });
    expect(cause.detail).toContain('10.20.30.40');
  });

  it('names PXE-118 at the agent stage when the iso was fetched and no session followed', () => {
    const cause = decideLiveCause(
      evidence({
        chain: chain({ kernelNetwork: 'static', kernelIp: '10.20.30.40' }),
        fetch: { atMs: SINCE_MS + 70_000, file: 'initrd.img' },
        iso: { atMs: SINCE_MS + 120_000 },
      }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-118', stage: 'agent' });
    expect(cause.detail).toContain('fetched the ISO');
  });

  it('prefers the live contact over the iso when both are recorded', () => {
    const cause = decideLiveCause(
      evidence({
        chain: chain({ kernelNetwork: 'static', kernelIp: '10.20.30.40' }),
        fetch: { atMs: SINCE_MS + 70_000, file: 'initrd.img' },
        iso: { atMs: SINCE_MS + 120_000 },
        contact: { atMs: SINCE_MS + 110_000 },
      }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-118', stage: 'agent' });
    expect(cause.detail).toContain('reached the zone controller');
  });

  it('names PXE-122 at the image stage for the run: static chain, initrd fetched, contact, no iso', () => {
    const cause = decideLiveCause(
      evidence({
        chain: chain({ kernelNetwork: 'static', kernelIp: '10.20.30.40', casperParams: 2, flavorReason: 'default' }),
        fetch: { atMs: SINCE_MS + 70_000, file: 'initrd.img' },
        contact: { atMs: SINCE_MS + 110_000 },
      }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-122', stage: 'image' });
    expect(cause.detail).toBe(
      'the live OS reached the zone controller at 1970-01-01T00:18:30.000Z from 10.20.30.40 but never fetched the discovery image',
    );
  });

  it('names the lease address in PXE-122 when a dhcp kernel reached the zone controller and fetched no iso', () => {
    const cause = decideLiveCause(
      evidence({
        chain: chain(),
        fetch: { atMs: SINCE_MS + 70_000, file: 'vmlinuz' },
        client: { at: SINCE_MS + 80_000, outcome: 'leased', mode: 'AUTHORITATIVE', ip: '10.0.0.44' },
        contact: { atMs: SINCE_MS + 110_000 },
      }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-122', stage: 'image' });
    expect(cause.detail).toContain('from 10.0.0.44');
  });

  it('names PXE-116 at the chain stage when the script was served but no image was fetched', () => {
    const cause = decideLiveCause(evidence({ chain: chain() }), clock);

    expect(cause).toMatchObject({ code: 'PXE-116', stage: 'chain' });
  });

  it('names PXE-116 at the chain stage when iPXE gave up chainloading and nothing followed', () => {
    const cause = decideLiveCause(
      evidence({
        dhcp: { outcome: 'leased', atMs: SINCE_MS + 30_000, mode: null },
        giveup: { atMs: SINCE_MS + 40_000, attempts: 8 },
      }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-116', stage: 'chain' });
    expect(cause.detail).toContain('gave up chainloading');
    expect(cause.detail).toContain('8 attempts');
  });

  it('does not name the give-up when a later chain and image fetch followed it', () => {
    const cause = decideLiveCause(
      evidence({
        giveup: { atMs: SINCE_MS + 40_000, attempts: 8 },
        chain: chain(),
        fetch: { atMs: SINCE_MS + 70_000, file: 'vmlinuz' },
      }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-117', stage: 'network' });
  });

  it('names PXE-118 at the agent stage when a discovery session reached the zone controller and no device session followed', () => {
    const cause = decideLiveCause(
      evidence({
        chain: chain({ flavor: 'light', flavorReason: 'default', kernelNetwork: 'dhcp' }),
        fetch: { atMs: SINCE_MS + 70_000, file: 'initrd.img' },
        session: { atMs: SINCE_MS + 150_000, peerIp: '10.0.0.44' },
      }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-118', stage: 'agent' });
    expect(cause.detail).toContain(MAC);
    expect(cause.detail).toContain(new Date(SINCE_MS + 150_000).toISOString());
    expect(cause.detail).toContain('10.0.0.44');
  });

  it('does not name the give-up when a discovery session followed it', () => {
    const cause = decideLiveCause(
      evidence({
        giveup: { atMs: SINCE_MS + 40_000, attempts: 8 },
        chain: chain(),
        session: { atMs: SINCE_MS + 90_000, peerIp: null },
      }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-118', stage: 'agent' });
    expect(cause.detail).not.toContain('gave up');
  });

  it('names PXE-111 at the chain stage when the mac is known and no pxe request arrived', () => {
    const cause = decideLiveCause(evidence(), clock);

    expect(cause).toMatchObject({ code: 'PXE-111', stage: 'chain' });
    expect(cause.detail).toContain(MAC);
  });

  it('names PXE-110 at the chain stage when the proxy allowlist refused the mac', () => {
    const cause = decideLiveCause(
      evidence({ dhcp: { outcome: 'refused-allowlist', atMs: SINCE_MS + 30_000, mode: null } }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-110', stage: 'chain' });
  });

  it('names the lease-time codes the shared trail table decides', () => {
    expect(
      decideLiveCause(evidence({ dhcp: { outcome: 'no-address', atMs: SINCE_MS + 30_000, mode: null } }), clock).code,
    ).toBe('PXE-114');
    expect(
      decideLiveCause(evidence({ dhcp: { outcome: 'nak', atMs: SINCE_MS + 30_000, mode: null } }), clock).code,
    ).toBe('PXE-115');
    expect(
      decideLiveCause(evidence({ dhcp: { outcome: 'no-subnet', atMs: SINCE_MS + 30_000, mode: null } }), clock).code,
    ).toBe('PXE-102');
  });

  it('falls back to PXE-107 at the chain stage when the zone controller answered but the script was never fetched', () => {
    const cause = decideLiveCause(
      evidence({ dhcp: { outcome: 'leased', atMs: SINCE_MS + 30_000, mode: null } }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-107', stage: 'chain' });
    expect(cause.detail).toContain('never fetched');
  });

  it('falls back to PXE-107 when no mac can be attributed to the device', () => {
    const cause = decideLiveCause(evidence({ mac: null }), clock);

    expect(cause).toMatchObject({ code: 'PXE-107', stage: 'chain' });
  });

  it('falls back to PXE-107 at the network stage when the chain marker predates the handoff fields', () => {
    const cause = decideLiveCause(
      evidence({
        chain: { atMs: SINCE_MS + 60_000, deviceId: DEVICE },
        fetch: { atMs: SINCE_MS + 70_000, file: 'vmlinuz' },
      }),
      clock,
    );

    expect(cause).toMatchObject({ code: 'PXE-107', stage: 'network' });
  });
});

interface StoreState {
  values: Record<string, string>;
  hashes: Record<string, Record<string, string>>;
}

function fakeStore(
  state: StoreState,
): BootMarkerStore & { scan: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> } {
  return {
    get: vi.fn(async (key: string) => state.values[key] ?? null),
    hgetall: vi.fn(async (key: string) => state.hashes[key] ?? {}),
    scan: vi.fn(async (pattern: string) => {
      const prefix = pattern.slice(0, -1);
      return Object.keys(state.values).filter((key) => key.startsWith(prefix));
    }),
  };
}

function plan(overrides: Partial<LifecyclePlan> = {}): LifecyclePlan {
  return {
    plan_id: PLAN,
    device_id: DEVICE,
    job_class: 'commission',
    status: JobStatus.RUNNING,
    created_at: SINCE_MS / 1000,
    started_at: SINCE_MS / 1000,
    completed_at: null,
    error: null,
    metadata: {},
    steps: [],
    ...overrides,
  };
}

describe('readLiveEvidence', () => {
  it('finds the device chain marker by scanning, then reads the mac-keyed markers and the ip-keyed contact', async () => {
    const store = fakeStore({
      values: {
        [`ipxe:chain:${MAC}`]: JSON.stringify(chain({ kernelNetwork: 'static', kernelIp: '10.20.30.40' })),
        'ipxe:chain:aa:aa:aa:aa:aa:aa': JSON.stringify(chain({ deviceId: 'other', atMs: SINCE_MS + 90_000 })),
        [`discovery:fetch:${MAC}`]: JSON.stringify({ atMs: SINCE_MS + 70_000, file: 'vmlinuz' }),
        [`discovery:iso:${DEVICE}`]: JSON.stringify({ atMs: SINCE_MS + 120_000 }),
        'live:contact:10.20.30.40': JSON.stringify({ atMs: SINCE_MS + 110_000 }),
      },
      hashes: { [`dhcp:pxe:${MAC}`]: { outcome: 'leased', at: String(SINCE_MS + 30_000), mode: 'AUTHORITATIVE' } },
    });
    const memo = { mac: null };

    const result = await readLiveEvidence(store, { deviceId: DEVICE, planId: PLAN }, SINCE_MS, memo);

    expect(result.mac).toBe(MAC);
    expect(result.chain?.kernelIp).toBe('10.20.30.40');
    expect(result.dhcp).toEqual({ outcome: 'leased', atMs: SINCE_MS + 30_000, mode: 'AUTHORITATIVE' });
    expect(result.fetch).toEqual({ atMs: SINCE_MS + 70_000, file: 'vmlinuz' });
    expect(result.iso).toEqual({ atMs: SINCE_MS + 120_000 });
    expect(result.contact).toEqual({ atMs: SINCE_MS + 110_000 });
    expect(memo.mac).toBe(MAC);
  });

  it('reads the chain marker directly once the mac is memoized', async () => {
    const store = fakeStore({ values: { [`ipxe:chain:${MAC}`]: JSON.stringify(chain()) }, hashes: {} });

    await readLiveEvidence(store, { deviceId: DEVICE, planId: PLAN }, SINCE_MS, { mac: MAC });

    expect(store.scan).not.toHaveBeenCalled();
    expect(store.get).toHaveBeenCalledWith(`ipxe:chain:${MAC}`);
  });

  it('keeps the mac but drops a chain marker from before this plan, and with it the stale markers', async () => {
    const store = fakeStore({
      values: {
        [`ipxe:chain:${MAC}`]: JSON.stringify(
          chain({ atMs: SINCE_MS - 5_000, kernelNetwork: 'static', kernelIp: '10.0.0.9' }),
        ),
        [`discovery:fetch:${MAC}`]: JSON.stringify({ atMs: SINCE_MS - 4_000, file: 'vmlinuz' }),
        'live:contact:10.0.0.9': JSON.stringify({ atMs: SINCE_MS - 3_000 }),
      },
      hashes: {},
    });

    const result = await readLiveEvidence(store, { deviceId: DEVICE, planId: PLAN }, SINCE_MS, { mac: null });

    expect(result.mac).toBe(MAC);
    expect(result.chain).toBeNull();
    expect(result.fetch).toBeNull();
    expect(result.contact).toBeNull();
  });

  it('reads the give-up marker at the chain mac and drops one from before this boot', async () => {
    const values = {
      [`ipxe:chain:${MAC}`]: JSON.stringify(chain()),
      [`ipxe:giveup:${MAC}`]: JSON.stringify({ atMs: SINCE_MS + 90_000, attempts: 8 }),
    };
    const target = { deviceId: DEVICE, planId: PLAN };

    const after = await readLiveEvidence(fakeStore({ values, hashes: {} }), target, SINCE_MS, { mac: null });
    values[`ipxe:giveup:${MAC}`] = JSON.stringify({ atMs: SINCE_MS + 30_000, attempts: 8 });
    const before = await readLiveEvidence(fakeStore({ values, hashes: {} }), target, SINCE_MS, { mac: null });

    expect(after.giveup).toEqual({ atMs: SINCE_MS + 90_000, attempts: 8 });
    expect(before.giveup).toBeNull();
  });

  it('reads the client lease at the chain mac since the chain and drops one from before it', async () => {
    const lease = { outcome: 'leased', mode: 'AUTHORITATIVE', ip: '10.0.0.44' };
    const values = {
      [`ipxe:chain:${MAC}`]: JSON.stringify(chain()),
      [`dhcp:client:${MAC}`]: JSON.stringify({ at: SINCE_MS + 80_000, ...lease }),
    };
    const target = { deviceId: DEVICE, planId: PLAN };

    const after = await readLiveEvidence(fakeStore({ values, hashes: {} }), target, SINCE_MS, { mac: null });
    values[`dhcp:client:${MAC}`] = JSON.stringify({ at: SINCE_MS + 50_000, ...lease });
    const before = await readLiveEvidence(fakeStore({ values, hashes: {} }), target, SINCE_MS, { mac: null });

    expect(after.client).toEqual({ at: SINCE_MS + 80_000, ...lease });
    expect(before.client).toBeNull();
  });

  it('reads the discovery session at the chain mac since the chain and drops one from before it', async () => {
    const session = { peerIp: '10.0.0.44' };
    const values = {
      [`ipxe:chain:${MAC}`]: JSON.stringify(chain()),
      [`live:session:${MAC}`]: JSON.stringify({ atMs: SINCE_MS + 90_000, ...session }),
    };
    const target = { deviceId: DEVICE, planId: PLAN };

    const after = await readLiveEvidence(fakeStore({ values, hashes: {} }), target, SINCE_MS, { mac: null });
    values[`live:session:${MAC}`] = JSON.stringify({ atMs: SINCE_MS + 30_000, ...session });
    const before = await readLiveEvidence(fakeStore({ values, hashes: {} }), target, SINCE_MS, { mac: null });

    expect(after.session).toEqual({ atMs: SINCE_MS + 90_000, ...session });
    expect(before.session).toBeNull();
  });

  it('finds the contact through the lease ip when the chain has no static kernel ip', async () => {
    const lease = { at: SINCE_MS + 80_000, outcome: 'leased', mode: 'AUTHORITATIVE', ip: '10.0.0.44' };
    const store = fakeStore({
      values: {
        [`ipxe:chain:${MAC}`]: JSON.stringify(chain()),
        [`dhcp:client:${MAC}`]: JSON.stringify(lease),
        'live:contact:10.0.0.44': JSON.stringify({ atMs: SINCE_MS + 110_000 }),
      },
      hashes: {},
    });

    const result = await readLiveEvidence(store, { deviceId: DEVICE, planId: PLAN }, SINCE_MS, { mac: null });

    expect(result.chain?.kernelIp).toBeNull();
    expect(result.client?.ip).toBe('10.0.0.44');
    expect(result.contact).toEqual({ atMs: SINCE_MS + 110_000 });
  });

  it('prefers the static kernel ip over the lease ip when the chain names one', async () => {
    const lease = { at: SINCE_MS + 80_000, outcome: 'leased', mode: 'AUTHORITATIVE', ip: '10.0.0.44' };
    const store = fakeStore({
      values: {
        [`ipxe:chain:${MAC}`]: JSON.stringify(chain({ kernelNetwork: 'static', kernelIp: '10.20.30.40' })),
        [`dhcp:client:${MAC}`]: JSON.stringify(lease),
        'live:contact:10.0.0.44': JSON.stringify({ atMs: SINCE_MS + 110_000 }),
      },
      hashes: {},
    });

    const result = await readLiveEvidence(store, { deviceId: DEVICE, planId: PLAN }, SINCE_MS, { mac: null });

    expect(result.contact).toBeNull();
    expect(store.get).toHaveBeenCalledWith('live:contact:10.20.30.40');
    expect(store.get).not.toHaveBeenCalledWith('live:contact:10.0.0.44');
  });

  it('reads no contact when neither the chain nor a lease names an address', async () => {
    const store = fakeStore({
      values: {
        [`ipxe:chain:${MAC}`]: JSON.stringify(chain()),
        'live:contact:10.0.0.44': JSON.stringify({ atMs: SINCE_MS + 110_000 }),
      },
      hashes: {},
    });

    const result = await readLiveEvidence(store, { deviceId: DEVICE, planId: PLAN }, SINCE_MS, { mac: null });

    expect(result.client).toBeNull();
    expect(result.contact).toBeNull();
    for (const [key] of store.get.mock.calls) expect(String(key)).not.toMatch(/^live:contact:/);
  });

  it('counts an older chain marker rendered for this plan', async () => {
    const store = fakeStore({
      values: { [`ipxe:chain:${MAC}`]: JSON.stringify(chain({ atMs: SINCE_MS - 5_000, jobId: PLAN })) },
      hashes: {},
    });

    const result = await readLiveEvidence(store, { deviceId: DEVICE, planId: PLAN }, SINCE_MS, { mac: null });

    expect(result.chain?.jobId).toBe(PLAN);
  });

  it('skips markers that do not parse and an unknown dhcp outcome reads as unrecognized', async () => {
    const store = fakeStore({
      values: {
        'ipxe:chain:bb:bb:bb:bb:bb:bb': 'not json',
        [`ipxe:chain:${MAC}`]: JSON.stringify(chain()),
      },
      hashes: { [`dhcp:pxe:${MAC}`]: { outcome: 'from-the-future', at: String(SINCE_MS + 1) } },
    });

    const result = await readLiveEvidence(store, { deviceId: DEVICE, planId: PLAN }, SINCE_MS, { mac: null });

    expect(result.mac).toBe(MAC);
    expect(result.dhcp).toEqual({ outcome: 'unrecognized', atMs: SINCE_MS + 1, mode: null });
  });
});

describe('LiveCauseDiagnosticFactory', () => {
  it('reports a cause before the agent stage as inconclusive so a slow boot never fails the wait early', async () => {
    const store = fakeStore({
      values: {
        [`ipxe:chain:${MAC}`]: JSON.stringify(chain()),
        [`discovery:fetch:${MAC}`]: JSON.stringify({ atMs: SINCE_MS + 70_000, file: 'vmlinuz' }),
      },
      hashes: {},
    });
    const factory = new LiveCauseDiagnosticFactory(
      store,
      () => ({ getPlan: async () => plan() }),
      () => NOW_MS,
    );

    const diagnostic = await factory.create({ deviceId: DEVICE, planId: PLAN })();

    expect(diagnostic).toMatchObject({ ok: false, inconclusive: true });
    expect(diagnostic?.reason).toMatchObject({ code: 'PXE-117', stage: 'network' });
  });

  it('names PXE-117 at the network stage, never PXE-111, for a chain that triggered the plan 1 ms before it started', async () => {
    const store = fakeStore({
      values: {
        [`ipxe:chain:${MAC}`]: JSON.stringify(
          chain({ atMs: SINCE_MS - 1, jobId: PLAN, kernelNetwork: 'dhcp-fallback' }),
        ),
        [`discovery:fetch:${MAC}`]: JSON.stringify({ atMs: SINCE_MS + 70_000, file: 'vmlinuz' }),
      },
      hashes: {},
    });
    const factory = new LiveCauseDiagnosticFactory(
      store,
      () => ({ getPlan: async () => plan() }),
      () => NOW_MS,
    );

    const diagnostic = await factory.create({ deviceId: DEVICE, planId: PLAN })();

    expect(diagnostic?.reason).toMatchObject({ code: 'PXE-117', stage: 'network' });
    expect(diagnostic?.reason?.code).not.toBe('PXE-111');
  });

  const ISO_AT_MS = SINCE_MS + 120_000;
  const SILENCE_S = 300;

  function agentStageStore(extra: Record<string, string> = {}) {
    return fakeStore({
      values: {
        [`ipxe:chain:${MAC}`]: JSON.stringify(chain({ kernelNetwork: 'static', kernelIp: '10.20.30.40' })),
        [`discovery:fetch:${MAC}`]: JSON.stringify({ atMs: SINCE_MS + 70_000, file: 'initrd.img' }),
        [`discovery:iso:${DEVICE}`]: JSON.stringify({ atMs: ISO_AT_MS }),
        ...extra,
      },
      hashes: {},
    });
  }

  function factoryAt(store: BootMarkerStore, nowMs: number, silenceS = SILENCE_S) {
    return new LiveCauseDiagnosticFactory(
      store,
      () => ({ getPlan: async () => plan() }),
      () => nowMs,
      () => silenceS,
    );
  }

  it('fails the wait with PXE-118 at the agent stage once the live OS stays without an agent for the silence window', async () => {
    const diagnostic = await factoryAt(agentStageStore(), ISO_AT_MS + SILENCE_S * 1000).create({
      deviceId: DEVICE,
      planId: PLAN,
    })();

    expect(diagnostic).toEqual({ ok: false, reason: expect.objectContaining({ code: 'PXE-118', stage: 'agent' }) });
  });

  it('keeps PXE-118 inconclusive while the live OS is still inside the silence window', async () => {
    const diagnostic = await factoryAt(agentStageStore(), ISO_AT_MS + SILENCE_S * 1000 - 1).create({
      deviceId: DEVICE,
      planId: PLAN,
    })();

    expect(diagnostic).toMatchObject({ ok: false, inconclusive: true, reason: { code: 'PXE-118', stage: 'agent' } });
  });

  it('measures the silence from the latest sign of the live OS, the contact after the iso', async () => {
    const contactAtMs = ISO_AT_MS + 200_000;
    const store = agentStageStore({ 'live:contact:10.20.30.40': JSON.stringify({ atMs: contactAtMs }) });

    const early = await factoryAt(store, ISO_AT_MS + SILENCE_S * 1000).create({ deviceId: DEVICE, planId: PLAN })();
    const late = await factoryAt(store, contactAtMs + SILENCE_S * 1000).create({ deviceId: DEVICE, planId: PLAN })();

    expect(early).toMatchObject({ inconclusive: true });
    expect(late).toEqual({ ok: false, reason: expect.objectContaining({ code: 'PXE-118', stage: 'agent' }) });
  });

  it('fails the wait when a light image opened a discovery session and no device agent followed', async () => {
    const sessionAtMs = SINCE_MS + 150_000;
    const store = fakeStore({
      values: {
        [`ipxe:chain:${MAC}`]: JSON.stringify(chain({ flavor: 'light', kernelNetwork: 'dhcp' })),
        [`discovery:fetch:${MAC}`]: JSON.stringify({ atMs: SINCE_MS + 70_000, file: 'initrd.img' }),
        [`live:session:${MAC}`]: JSON.stringify({ atMs: sessionAtMs, peerIp: '10.0.0.44' }),
      },
      hashes: {},
    });

    const diagnostic = await factoryAt(store, sessionAtMs + SILENCE_S * 1000).create({
      deviceId: DEVICE,
      planId: PLAN,
    })();

    expect(diagnostic).toEqual({ ok: false, reason: expect.objectContaining({ code: 'PXE-118', stage: 'agent' }) });
  });

  it('never fails early on PXE-118 at the network stage, where the live OS never reached the zone controller', async () => {
    const store = fakeStore({
      values: {
        [`ipxe:chain:${MAC}`]: JSON.stringify(chain({ kernelNetwork: 'static', kernelIp: '10.20.30.40' })),
        [`discovery:fetch:${MAC}`]: JSON.stringify({ atMs: SINCE_MS + 70_000, file: 'initrd.img' }),
      },
      hashes: {},
    });

    const diagnostic = await factoryAt(store, NOW_MS).create({ deviceId: DEVICE, planId: PLAN })();

    expect(diagnostic).toMatchObject({ ok: false, inconclusive: true, reason: { code: 'PXE-118', stage: 'network' } });
  });

  it('hands the wait the silence start and the live address to probe at the failure', async () => {
    const onSilence = vi.fn();

    await factoryAt(agentStageStore(), NOW_MS).create({ deviceId: DEVICE, planId: PLAN }, onSilence)();

    expect(onSilence).toHaveBeenCalledExactlyOnceWith({ sinceMs: ISO_AT_MS, liveIp: '10.20.30.40' });
  });

  it('probes the discovery session peer of a light image, which has no rendered address', async () => {
    const sessionAtMs = SINCE_MS + 150_000;
    const store = fakeStore({
      values: {
        [`ipxe:chain:${MAC}`]: JSON.stringify(chain({ flavor: 'light', kernelNetwork: 'dhcp' })),
        [`discovery:fetch:${MAC}`]: JSON.stringify({ atMs: SINCE_MS + 70_000, file: 'initrd.img' }),
        [`live:session:${MAC}`]: JSON.stringify({ atMs: sessionAtMs, peerIp: '10.0.0.44' }),
      },
      hashes: {},
    });
    const onSilence = vi.fn();

    await factoryAt(store, NOW_MS).create({ deviceId: DEVICE, planId: PLAN }, onSilence)();

    expect(onSilence).toHaveBeenCalledExactlyOnceWith({ sinceMs: sessionAtMs, liveIp: '10.0.0.44' });
  });

  it('reports no silence for a cause before the agent stage', async () => {
    const store = fakeStore({
      values: {
        [`ipxe:chain:${MAC}`]: JSON.stringify(chain({ kernelNetwork: 'static', kernelIp: '10.20.30.40' })),
        [`discovery:fetch:${MAC}`]: JSON.stringify({ atMs: SINCE_MS + 70_000, file: 'initrd.img' }),
      },
      hashes: {},
    });
    const onSilence = vi.fn();

    await factoryAt(store, NOW_MS).create({ deviceId: DEVICE, planId: PLAN }, onSilence)();

    expect(onSilence).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('leaves PXE-118 inconclusive when the silence window is turned off', async () => {
    const diagnostic = await factoryAt(agentStageStore(), NOW_MS, 0).create({ deviceId: DEVICE, planId: PLAN })();

    expect(diagnostic).toMatchObject({ ok: false, inconclusive: true, reason: { code: 'PXE-118', stage: 'agent' } });
  });

  it('names PXE-107 when the plan cannot be read', async () => {
    const factory = new LiveCauseDiagnosticFactory(fakeStore({ values: {}, hashes: {} }), () => ({
      getPlan: async () => null,
    }));

    const diagnostic = await factory.create({ deviceId: DEVICE, planId: PLAN })();

    expect(diagnostic?.reason).toMatchObject({ code: 'PXE-107', stage: null });
    expect(diagnostic?.reason?.detail).toContain(PLAN);
  });

  it('names PXE-107 when the marker store throws or is not bound', async () => {
    const broken = fakeStore({ values: {}, hashes: {} });
    broken.scan.mockRejectedValue(new Error('redis gone'));
    const plans = () => ({ getPlan: async () => plan() });

    const fromThrow = await new LiveCauseDiagnosticFactory(broken, plans).create({ deviceId: DEVICE, planId: PLAN })();
    const fromUnbound = await new LiveCauseDiagnosticFactory(null, plans).create({ deviceId: DEVICE, planId: PLAN })();

    expect(fromThrow?.reason).toMatchObject({ code: 'PXE-107', stage: null });
    expect(fromThrow?.reason?.detail).toContain('redis gone');
    expect(fromUnbound?.reason).toMatchObject({ code: 'PXE-107', stage: null });
  });
});
