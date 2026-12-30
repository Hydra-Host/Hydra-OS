import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { discoveryFetch, discoveryIso, ipxeChainHit, liveContact, liveSession } from '../../common/redis/hub-wire-keys';
import { clearZoneCrypto, installZoneCrypto } from '../../oob/steps/__test__/sealed-bmc.testutil';
import { PlanCancelled } from '../../saga-framework/saga-runner.service';
import { JobStatus } from '../../saga-framework/state.types';
import { BootMarkerReader } from '../boot-marker-reader';
import { WaitForLiveContactStep } from '../steps/wait-for-live-contact.step';

import { DEVICE_ID, FakeMarkerStore, MAC, makeCtx, makeWait, POWERED_ON_AT_MS } from './boot-watch.testutil';

const MEASURED = { resolve_pxe_macs: { measured: true, macs: [MAC], source: 'redfish' } };
const UNMEASURED = { resolve_pxe_macs: { measured: false, macs: [], reason: 'unmodeled' } };
const POWER_ON = { verify_power_on: { verified: true, powered_on_at_ms: POWERED_ON_AT_MS } };
const CHAIN_AT_MS = POWERED_ON_AT_MS + 5_000;
const KERNEL_IP = '10.0.1.50';
const BUDGET_MS = 240_000;
const PLAN_ID = 'plan-1';
const PLACEHOLDER_ID = 'placeholder-1';
const CHAIN_WAIT = {
  wait_for_ipxe_chain: {
    chained: true,
    mac: MAC,
    at_ms: CHAIN_AT_MS,
    pending: true,
    kernel_network: 'dhcp',
    flavor: 'light',
  },
};

const chain = (kernelNetwork: 'static' | 'dhcp-fallback' | 'dhcp') => ({
  atMs: CHAIN_AT_MS,
  deviceId: null,
  flavor: 'full',
  flavorReason: 'default',
  kernelNetwork,
  kernelIp: kernelNetwork === 'static' ? KERNEL_IP : null,
  casperParams: kernelNetwork === 'static' ? 4 : 0,
  jobId: 'plan-1',
});

beforeEach(installZoneCrypto);
afterEach(clearZoneCrypto);

function ctx(attachWarning = vi.fn(), publishDeadline = vi.fn(async () => {})) {
  return makeCtx({
    stepName: 'wait_for_live_contact',
    stepResults: { ...POWER_ON, ...MEASURED },
    attachWarning,
    publishDeadline,
  });
}

function enrichCtx(stepResults: Record<string, unknown> = CHAIN_WAIT, attachWarning = vi.fn()) {
  return makeCtx({
    stepName: 'wait_for_live_contact',
    deviceId: PLAN_ID,
    stepResults: { ...POWER_ON, ...UNMEASURED, ...stepResults },
    attachWarning,
  });
}

describe('WaitForLiveContactStep', () => {
  it('completes when the live os health check arrives from the rendered kernel address', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), chain('static'));
    store.setJson(discoveryFetch(MAC), { atMs: CHAIN_AT_MS + 5_000, file: 'vmlinuz' });
    const wait = makeWait({}, (count) => {
      if (count === 2) store.setJson(liveContact(KERNEL_IP), { atMs: wait.now() });
    });
    const publishDeadline = vi.fn(async () => {});
    const attachWarning = vi.fn();
    const start = wait.now();
    const step = new WaitForLiveContactStep(new BootMarkerReader(store), wait.deps);

    const result = await step.execute(ctx(attachWarning, publishDeadline));

    expect(result).toMatchObject({ contacted: true, mac: MAC, via: 'health' });
    expect(publishDeadline).toHaveBeenCalledWith({ deadline_at_ms: start + BUDGET_MS, budget_ms: BUDGET_MS });
    expect(attachWarning).not.toHaveBeenCalled();
  });

  it('completes on the iso fetch for a dhcp kernel the zone controller cannot match by address', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), chain('dhcp'));
    store.setJson(discoveryFetch(MAC), { atMs: CHAIN_AT_MS + 5_000, file: 'initrd.img' });
    store.setJson(discoveryIso(DEVICE_ID), { atMs: CHAIN_AT_MS + 30_000 });
    const step = new WaitForLiveContactStep(new BootMarkerReader(store), makeWait().deps);

    expect(await step.execute(ctx())).toEqual({ contacted: true, mac: MAC, via: 'iso', at_ms: CHAIN_AT_MS + 30_000 });
  });

  it('scans the chain markers once across polls for an unattributed target', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { ...chain('static'), deviceId: DEVICE_ID });
    store.setJson(discoveryFetch(MAC), { atMs: CHAIN_AT_MS + 5_000, file: 'vmlinuz' });
    const scan = vi.spyOn(store, 'scan');
    const wait = makeWait({}, (count) => {
      if (count === 3) store.setJson(liveContact(KERNEL_IP), { atMs: wait.now() });
    });
    const step = new WaitForLiveContactStep(new BootMarkerReader(store), wait.deps);

    const result = await step.execute(
      makeCtx({
        stepName: 'wait_for_live_contact',
        stepResults: { ...POWER_ON, resolve_pxe_macs: { measured: false, macs: [], reason: 'unmodeled' } },
      }),
    );

    expect(result).toMatchObject({ contacted: true, mac: MAC, via: 'health' });
    expect(wait.sleeps).toHaveLength(3);
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('warns PXE-117 at the deadline for a dhcp-fallback kernel that fetched its images and never called back', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), chain('dhcp-fallback'));
    store.setJson(discoveryFetch(MAC), { atMs: CHAIN_AT_MS + 5_000, file: 'vmlinuz' });
    const wait = makeWait({ pollIntervalMs: 30_000 });
    const attachWarning = vi.fn();
    const step = new WaitForLiveContactStep(new BootMarkerReader(store), wait.deps);

    const result = await step.execute(ctx(attachWarning));

    expect(result).toEqual({
      contacted: false,
      outcome: 'live_no_contact',
      reason: { code: 'PXE-117', stage: 'network', detail: expect.stringContaining('ip=dhcp (dhcp-fallback)') },
    });
    expect(attachWarning).toHaveBeenCalledWith({
      code: 'PXE-117',
      message: expect.stringMatching(/^PXE-117 \(network\): /),
    });
  });

  it('warns PXE-118 when the served image never reached the zone controller over its static address', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), chain('static'));
    store.setJson(discoveryFetch(MAC), { atMs: CHAIN_AT_MS + 5_000, file: 'vmlinuz' });
    const attachWarning = vi.fn();
    const step = new WaitForLiveContactStep(new BootMarkerReader(store), makeWait({ pollIntervalMs: 30_000 }).deps);

    const result = await step.execute(ctx(attachWarning));

    expect(result).toMatchObject({ contacted: false, reason: { code: 'PXE-118', stage: 'network' } });
    expect(attachWarning).toHaveBeenCalledWith({ code: 'PXE-118', message: expect.stringContaining(KERNEL_IP) });
  });

  it('names silence PXE-111 for a measured mac and PXE-107 for an unattributed one, never throwing', async () => {
    const measured = new WaitForLiveContactStep(
      new BootMarkerReader(new FakeMarkerStore()),
      makeWait({ pollIntervalMs: 30_000 }).deps,
    );
    const unattributed = new WaitForLiveContactStep(
      new BootMarkerReader(new FakeMarkerStore()),
      makeWait({ pollIntervalMs: 30_000 }).deps,
    );
    const warnings: string[] = [];
    const attachWarning = vi.fn((warning: { code: string }) => warnings.push(warning.code));

    const silent = await measured.execute(ctx(attachWarning));
    const unknown = await unattributed.execute(
      makeCtx({
        stepResults: { ...POWER_ON, resolve_pxe_macs: { measured: false, macs: [], reason: 'unmodeled' } },
        attachWarning,
      }),
    );

    expect(silent).toMatchObject({ contacted: false, reason: { code: 'PXE-111', stage: 'chain' } });
    expect(unknown).toMatchObject({ contacted: false, reason: { code: 'PXE-107', stage: 'chain' } });
    expect(warnings).toEqual(['PXE-111', 'PXE-107']);
  });

  it('reads the live evidence at the mac the chain wait attributed when resolve_pxe_macs measured none', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { ...chain('static'), deviceId: PLACEHOLDER_ID });
    store.setJson(discoveryFetch(MAC), { atMs: CHAIN_AT_MS + 5_000, file: 'vmlinuz' });
    store.setJson(liveContact(KERNEL_IP), { atMs: CHAIN_AT_MS + 20_000 });
    const scan = vi.spyOn(store, 'scan');
    const step = new WaitForLiveContactStep(new BootMarkerReader(store), makeWait().deps);

    const result = await step.execute(enrichCtx());

    expect(result).toEqual({ contacted: true, mac: MAC, via: 'health', at_ms: CHAIN_AT_MS + 20_000 });
    expect(scan).not.toHaveBeenCalled();
  });

  it('names PXE-117 instead of PXE-107 for the enrich light boot once the chain wait names the mac', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { ...chain('dhcp'), deviceId: PLACEHOLDER_ID, flavor: 'light' });
    store.setJson(discoveryFetch(MAC), { atMs: CHAIN_AT_MS + 5_000, file: 'initrd.img' });
    const attachWarning = vi.fn();
    const step = new WaitForLiveContactStep(new BootMarkerReader(store), makeWait({ pollIntervalMs: 30_000 }).deps);

    const result = await step.execute(enrichCtx(CHAIN_WAIT, attachWarning));

    expect(result).toMatchObject({
      contacted: false,
      reason: { code: 'PXE-117', stage: 'network', detail: expect.stringContaining('the light image') },
    });
    expect(attachWarning).toHaveBeenCalledWith({ code: 'PXE-117', message: expect.stringMatching(/^PXE-117 /) });
  });

  it('keeps the unattributed fallback when the chain wait skipped', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { ...chain('static'), deviceId: DEVICE_ID });
    store.setJson(discoveryFetch(MAC), { atMs: CHAIN_AT_MS + 5_000, file: 'vmlinuz' });
    store.setJson(liveContact(KERNEL_IP), { atMs: CHAIN_AT_MS + 20_000 });
    const scan = vi.spyOn(store, 'scan');
    const step = new WaitForLiveContactStep(new BootMarkerReader(store), makeWait().deps);

    const result = await step.execute(
      makeCtx({
        stepName: 'wait_for_live_contact',
        stepResults: {
          ...POWER_ON,
          ...UNMEASURED,
          wait_for_ipxe_chain: { skipped: true, reason: 'Hydra OS Live already running' },
        },
      }),
    );

    expect(result).toMatchObject({ contacted: true, mac: MAC, via: 'health' });
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('completes on the discovery agent session for a light image that never calls the health check', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { ...chain('dhcp'), deviceId: PLACEHOLDER_ID, flavor: 'light' });
    store.setJson(discoveryFetch(MAC), { atMs: CHAIN_AT_MS + 5_000, file: 'initrd.img' });
    let sessionAtMs = 0;
    const wait = makeWait({}, (count) => {
      if (count !== 2) return;
      sessionAtMs = wait.now();
      store.setJson(liveSession(MAC), { atMs: sessionAtMs, peerIp: '10.0.1.77' });
    });
    const attachWarning = vi.fn();
    const step = new WaitForLiveContactStep(new BootMarkerReader(store), wait.deps);

    const result = await step.execute(enrichCtx(CHAIN_WAIT, attachWarning));

    expect(result).toEqual({ contacted: true, mac: MAC, via: 'session', at_ms: sessionAtMs });
    expect(attachWarning).not.toHaveBeenCalled();
  });

  it('drops a discovery session older than the chain and warns PXE-117', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { ...chain('dhcp'), deviceId: PLACEHOLDER_ID, flavor: 'light' });
    store.setJson(discoveryFetch(MAC), { atMs: CHAIN_AT_MS + 5_000, file: 'initrd.img' });
    store.setJson(liveSession(MAC), { atMs: CHAIN_AT_MS - 1_000, peerIp: '10.0.1.77' });
    const attachWarning = vi.fn();
    const step = new WaitForLiveContactStep(new BootMarkerReader(store), makeWait({ pollIntervalMs: 30_000 }).deps);

    const result = await step.execute(enrichCtx(CHAIN_WAIT, attachWarning));

    expect(result).toMatchObject({ contacted: false, reason: { code: 'PXE-117', stage: 'network' } });
    expect(attachWarning).toHaveBeenCalledWith({ code: 'PXE-117', message: expect.stringMatching(/^PXE-117 /) });
  });

  it('warns PXE-107 when the markers cannot be read instead of throwing', async () => {
    const broken = new FakeMarkerStore();
    broken.failing = new Error('redis away');
    const step = new WaitForLiveContactStep(new BootMarkerReader(broken), makeWait().deps);
    const attachWarning = vi.fn();

    const result = await step.execute(ctx(attachWarning));

    expect(result).toMatchObject({
      contacted: false,
      reason: { code: 'PXE-107', detail: expect.stringContaining('redis away') },
    });
    expect(attachWarning).toHaveBeenCalledWith({ code: 'PXE-107', message: expect.stringContaining('redis away') });
  });

  it('still ends as PlanCancelled when the hub cancels the plan', async () => {
    const wait = makeWait({}, (count) => {
      if (count === 1 && wait.plan.current) wait.plan.current = { ...wait.plan.current, status: JobStatus.CANCELLED };
    });
    const step = new WaitForLiveContactStep(new BootMarkerReader(new FakeMarkerStore()), wait.deps);

    await expect(step.execute(ctx())).rejects.toBeInstanceOf(PlanCancelled);
  });
});
