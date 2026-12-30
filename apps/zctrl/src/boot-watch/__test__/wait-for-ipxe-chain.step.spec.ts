import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PENDING_DEVICE_TTL_S } from '../../common/redis/boot-markers.schema';
import { dhcpPxeDecision, discoveryPending, ipxeChainHit, ipxeGiveup } from '../../common/redis/hub-wire-keys';
import { clearZoneCrypto, installZoneCrypto } from '../../oob/steps/__test__/sealed-bmc.testutil';
import { PlanCancelled } from '../../saga-framework/saga-runner.service';
import { JobStatus } from '../../saga-framework/state.types';
import { BootMarkerReader } from '../boot-marker-reader';
import { WaitForIpxeChainStep } from '../steps/wait-for-ipxe-chain.step';

import {
  BMC_IP,
  CLAIMING_DEVICE_ID,
  decisionHash,
  DEVICE_ID,
  failure,
  FakeMarkerStore,
  MAC,
  makeCtx,
  makeWait,
  POWERED_ON_AT_MS,
  recordDevice,
  SIM_HANDOFF,
  SYSTEM_UUID,
} from './boot-watch.testutil';

const OTHER_MAC = 'aa:bb:cc:dd:ee:02';
const MEASURED = { resolve_pxe_macs: { measured: true, macs: [MAC], source: 'redfish' } };
const MEASURED_PAIR = { resolve_pxe_macs: { measured: true, macs: [MAC, OTHER_MAC], source: 'redfish' } };
const POWER_ON = { verify_power_on: { verified: true, powered_on_at_ms: POWERED_ON_AT_MS } };
const CHAIN_AT_MS = POWERED_ON_AT_MS + 40_000;
const BUDGET_MS = 240_000;

const handoff = (kernelNetwork: 'static' | 'dhcp-fallback' | 'dhcp') => ({
  flavor: 'light',
  flavorReason: 'tag',
  kernelNetwork,
  kernelIp: kernelNetwork === 'static' ? '10.0.1.50' : null,
  casperParams: kernelNetwork === 'static' ? 4 : 0,
  jobId: 'plan-1',
});

beforeEach(installZoneCrypto);
afterEach(clearZoneCrypto);

function ctx(overrides: Record<string, unknown> = {}) {
  return makeCtx({ stepName: 'wait_for_ipxe_chain', stepResults: { ...POWER_ON, ...MEASURED, ...overrides } });
}

describe('WaitForIpxeChainStep', () => {
  it('completes on a chain marker with a pending record for an unknown machine and publishes the 240 s deadline', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { atMs: CHAIN_AT_MS, deviceId: null, ...handoff('static') });
    store.hashes.set(discoveryPending(MAC), { mac: MAC, ipmi_ip: BMC_IP });
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('leased', CHAIN_AT_MS - 2_000, 'AUTHORITATIVE'));
    const wait = makeWait();
    const publishDeadline = vi.fn(async () => {});
    const attachWarning = vi.fn();
    const start = wait.now();
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), wait.deps);

    const result = await step.execute({ ...ctx(), publishDeadline, attachWarning });

    expect(result).toEqual({
      chained: true,
      mac: MAC,
      at_ms: CHAIN_AT_MS,
      pending: true,
      kernel_network: 'static',
      flavor: 'light',
    });
    expect(publishDeadline).toHaveBeenCalledWith({ deadline_at_ms: start + BUDGET_MS, budget_ms: BUDGET_MS });
    expect(attachWarning).not.toHaveBeenCalled();
  });

  it('completes on a chain marker that names the device even without a pending record', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { atMs: CHAIN_AT_MS, deviceId: DEVICE_ID, ...handoff('static') });
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('offered', CHAIN_AT_MS - 2_000, 'PROXY'));
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), makeWait().deps);

    expect(await step.execute(ctx())).toMatchObject({ chained: true, pending: false });
    expect(store.hsets).toEqual([]);
  });

  it('names the bmc in the pending record of an unknown machine once its chain hit completes the wait', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { atMs: CHAIN_AT_MS, deviceId: null, ...handoff('dhcp') });
    store.hashes.set(discoveryPending(MAC), { mac: MAC, ipmi_ip: '' });
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('leased', CHAIN_AT_MS - 2_000, 'AUTHORITATIVE'));
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), makeWait().deps);

    const result = await step.execute(ctx());

    expect(result).toMatchObject({ chained: true, pending: true, kernel_network: 'dhcp' });
    expect(store.hashes.get(discoveryPending(MAC))).toEqual({ mac: MAC, ipmi_ip: BMC_IP });
    expect(store.hsets).toEqual([
      { key: discoveryPending(MAC), mapping: { ipmi_ip: BMC_IP }, ttl: PENDING_DEVICE_TTL_S },
    ]);
  });

  it('leaves a pending record that already names a bmc alone', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { atMs: CHAIN_AT_MS, deviceId: null, ...handoff('static') });
    store.hashes.set(discoveryPending(MAC), { mac: MAC, ipmi_ip: '10.0.0.99' });
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), makeWait().deps);

    expect(await step.execute(ctx())).toMatchObject({ chained: true, pending: true });
    expect(store.hashes.get(discoveryPending(MAC))).toEqual({ mac: MAC, ipmi_ip: '10.0.0.99' });
    expect(store.hsets).toEqual([]);
  });

  it('warns PXE-117 and continues when the netplan fell back to dhcp and the zone controller served no dhcp mode', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { atMs: CHAIN_AT_MS, deviceId: null, ...handoff('dhcp-fallback') });
    store.hashes.set(discoveryPending(MAC), { mac: MAC, ipmi_ip: BMC_IP });
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('offered', POWERED_ON_AT_MS - 90_000, 'PROXY'));
    const wait = makeWait();
    const attachWarning = vi.fn();
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), wait.deps);

    const result = await step.execute({ ...ctx(), attachWarning });

    expect(result).toMatchObject({ chained: true, kernel_network: 'dhcp-fallback' });
    expect(attachWarning).toHaveBeenCalledTimes(1);
    expect(attachWarning).toHaveBeenCalledWith({
      code: 'PXE-117',
      message: expect.stringContaining('fell back to DHCP and the zone controller served no DHCP mode'),
    });
    expect(wait.logger.warning).toHaveBeenCalledTimes(1);
  });

  it('does not warn on a dhcp fallback when the zone controller answered dhcp for this boot', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { atMs: CHAIN_AT_MS, deviceId: null, ...handoff('dhcp-fallback') });
    store.hashes.set(discoveryPending(MAC), { mac: MAC, ipmi_ip: BMC_IP });
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('leased', CHAIN_AT_MS - 2_000, 'AUTHORITATIVE'));
    const attachWarning = vi.fn();
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), makeWait().deps);

    await step.execute({ ...ctx(), attachWarning });

    expect(attachWarning).not.toHaveBeenCalled();
  });

  it('keeps waiting past a chain marker the zone controller could tie to neither this device nor its bmc', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { atMs: CHAIN_AT_MS, deviceId: 'device-9', ...handoff('static') });
    const wait = makeWait({ pollIntervalMs: 20_000 });
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), wait.deps);

    const error = await failure(step.execute(ctx()));

    expect(error.outcome).toBe('ipxe_no_chain');
    expect(error.reason).toEqual({ code: 'PXE-107', stage: 'chain', detail: expect.stringContaining(MAC) });
    expect(error.stepResult).toEqual({ chained: false, macs: [MAC], outcome: 'ipxe_no_chain', reason: error.reason });
  });

  it('returns the ipxe_no_chain deadline from advise as an advisory step result', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { atMs: CHAIN_AT_MS, deviceId: 'device-9', ...handoff('static') });
    const wait = makeWait({ pollIntervalMs: 20_000 });
    const attachWarning = vi.fn();
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), wait.deps);

    const result = await step.advise({ ...ctx(), attachWarning });

    expect(result).toMatchObject({
      chained: false,
      macs: [MAC],
      outcome: 'ipxe_no_chain',
      reason: { code: 'PXE-107', stage: 'chain' },
      advisory: true,
    });
    expect(attachWarning).toHaveBeenCalledWith(expect.objectContaining({ code: 'PXE-107' }));
    expect(wait.logger.warning).toHaveBeenCalledWith(
      expect.stringContaining('wait_for_ipxe_chain ended without confirming the boot'),
      { jobId: 'job-1' },
    );
  });

  it('returns ipxe_no_chain from advise for a known device attributed by its earlier chain marker', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { atMs: POWERED_ON_AT_MS - 86_000_000, deviceId: DEVICE_ID });
    const wait = makeWait({ pollIntervalMs: 20_000 });
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), wait.deps);

    const result = await step.advise(
      makeCtx({
        stepName: 'wait_for_ipxe_chain',
        stepResults: { live_reboot_verify_power_on: { verified: true, powered_on_at_ms: POWERED_ON_AT_MS } },
      }),
    );

    expect(result).toMatchObject({
      chained: false,
      macs: [MAC],
      outcome: 'ipxe_no_chain',
      reason: { code: 'PXE-107', stage: 'chain', detail: expect.stringContaining(`no PXE request from ${MAC}`) },
      advisory: true,
    });
  });

  it('names no pxe request at the deadline when no dhcp decision followed power-on', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('leased', POWERED_ON_AT_MS - 60_000, 'AUTHORITATIVE'));
    const wait = makeWait({ pollIntervalMs: 20_000 });
    const within = `within 250s after power-on at ${new Date(POWERED_ON_AT_MS).toISOString()}`;
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), wait.deps);

    const error = await failure(step.execute(ctx()));

    expect(error.outcome).toBe('ipxe_no_chain');
    expect(error.reason).toEqual({
      code: 'PXE-107',
      stage: 'chain',
      detail: `no PXE request from ${MAC} and no boot script fetch reached the zone controller ${within}`,
    });
  });

  it('names the answered pxe request at the deadline when a dhcp decision followed power-on', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('leased', POWERED_ON_AT_MS + 5_000, 'AUTHORITATIVE'));
    const wait = makeWait({ pollIntervalMs: 20_000 });
    const within = `within 250s after power-on at ${new Date(POWERED_ON_AT_MS).toISOString()}`;
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), wait.deps);

    const error = await failure(step.execute(ctx()));

    expect(error.outcome).toBe('ipxe_no_chain');
    expect(error.reason.detail).toBe(
      `the zone controller answered the PXE request from ${MAC} but the boot script was not fetched ${within}`,
    );
  });

  it('names the refusal at the deadline when the zone controller refused the pxe request after power-on', async () => {
    const store = new FakeMarkerStore();
    const refusedAtMs = POWERED_ON_AT_MS + 5_000;
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('refused-allowlist', refusedAtMs, 'AUTHORITATIVE'));
    const wait = makeWait({ pollIntervalMs: 20_000 });
    const within = `within 250s after power-on at ${new Date(POWERED_ON_AT_MS).toISOString()}`;
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), wait.deps);

    const error = await failure(step.execute(ctx()));

    expect(error.outcome).toBe('ipxe_no_chain');
    expect(error.reason.detail).toBe(
      `the zone controller decided refused-allowlist for the PXE request from ${MAC} at ${new Date(refusedAtMs).toISOString()} and no boot script fetch reached the zone controller ${within}`,
    );
  });

  it('keeps ipxe_no_chain with a neutral deadline text when the dhcp decision read fails', async () => {
    const store = new FakeMarkerStore();
    vi.spyOn(store, 'hgetall').mockRejectedValue(new Error('redis away'));
    const wait = makeWait({ pollIntervalMs: 20_000 });
    const within = `within 250s after power-on at ${new Date(POWERED_ON_AT_MS).toISOString()}`;
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), wait.deps);

    const error = await failure(step.execute(ctx()));

    expect(error.outcome).toBe('ipxe_no_chain');
    expect(error.reason.detail).toBe(`no boot script fetch from ${MAC} reached the zone controller ${within}`);
  });

  it('returns an unevaluated advisory result from advise when the marker store fails', async () => {
    const store = new FakeMarkerStore();
    store.failing = new Error('redis away');
    const wait = makeWait({ pollIntervalMs: 20_000 });
    const attachWarning = vi.fn();
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), wait.deps);

    const result = await step.advise({ ...ctx(), attachWarning });

    expect(result).toMatchObject({
      advisory: true,
      outcome: null,
      reason: { stage: null, detail: expect.stringContaining('the boot wait could not run (redis away)') },
    });
    expect(attachWarning).toHaveBeenCalledTimes(1);
  });

  it('decides PXE-119 identity_claimed when the chain marker names another real device and no pending record exists', async () => {
    const store = new FakeMarkerStore();
    recordDevice(store, CLAIMING_DEVICE_ID);
    store.setJson(ipxeChainHit(MAC), { atMs: CHAIN_AT_MS, deviceId: CLAIMING_DEVICE_ID, ...SIM_HANDOFF });
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('leased', CHAIN_AT_MS - 2_000, 'AUTHORITATIVE'));
    const wait = makeWait();
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), wait.deps);

    const error = await failure(step.execute(ctx()));

    expect(error.outcome).toBe('identity_claimed');
    expect(error.reason).toEqual({
      code: 'PXE-119',
      stage: 'chain',
      detail: `the hub still records MAC ${MAC}, which the machine at BMC ${BMC_IP} booted from, as device ${CLAIMING_DEVICE_ID}; the PXE boot from ${MAC} at ${new Date(CHAIN_AT_MS).toISOString()} was served as that device and wrote no discovery:pending record`,
    });
    expect(error.stepResult).toEqual({
      chained: true,
      mac: MAC,
      at_ms: CHAIN_AT_MS,
      pending: false,
      claimed_by: CLAIMING_DEVICE_ID,
      system_uuid: null,
      outcome: 'identity_claimed',
      reason: error.reason,
    });
    expect(store.hsets).toEqual([]);
    expect(wait.sleeps).toEqual([]);
  });

  it('names the system uuid in identity_claimed when the resolve step recorded one', async () => {
    const store = new FakeMarkerStore();
    recordDevice(store, CLAIMING_DEVICE_ID);
    store.setJson(ipxeChainHit(MAC), { atMs: CHAIN_AT_MS, deviceId: CLAIMING_DEVICE_ID, ...SIM_HANDOFF });
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), makeWait().deps);

    const error = await failure(
      step.execute(
        ctx({ resolve_pxe_macs: { measured: true, macs: [MAC], systemUuid: SYSTEM_UUID, source: 'redfish' } }),
      ),
    );

    expect(error.outcome).toBe('identity_claimed');
    expect(error.reason.detail).toContain(
      `system UUID ${SYSTEM_UUID}, which BMC ${BMC_IP} reports, as device ${CLAIMING_DEVICE_ID}`,
    );
    expect(error.stepResult['system_uuid']).toBe(SYSTEM_UUID);
  });

  it('keeps waiting past a chain marker naming a placeholder and ends ipxe_no_chain at the deadline', async () => {
    const store = new FakeMarkerStore();
    recordDevice(store, 'device-3', { placeholder: true });
    store.setJson(ipxeChainHit(MAC), { atMs: CHAIN_AT_MS, deviceId: 'device-3', ...handoff('static') });
    const wait = makeWait({ pollIntervalMs: 20_000 });
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), wait.deps);

    const error = await failure(step.execute(ctx()));

    expect(error.outcome).toBe('ipxe_no_chain');
    expect(error.reason.code).toBe('PXE-107');
  });

  it('completes on the sibling mac when the first was served as another device', async () => {
    const store = new FakeMarkerStore();
    recordDevice(store, CLAIMING_DEVICE_ID);
    store.setJson(ipxeChainHit(MAC), { atMs: CHAIN_AT_MS, deviceId: CLAIMING_DEVICE_ID, ...SIM_HANDOFF });
    store.setJson(ipxeChainHit(OTHER_MAC), { atMs: CHAIN_AT_MS + 1_000, deviceId: DEVICE_ID, ...handoff('static') });
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), makeWait().deps);

    const result = await step.execute(ctx(MEASURED_PAIR));

    expect(result).toMatchObject({ chained: true, mac: OTHER_MAC, at_ms: CHAIN_AT_MS + 1_000, pending: false });
  });

  it('decides identity_claimed over a sibling give-up once every candidate was read', async () => {
    const store = new FakeMarkerStore();
    recordDevice(store, CLAIMING_DEVICE_ID);
    store.setJson(ipxeChainHit(MAC), { atMs: CHAIN_AT_MS, deviceId: CLAIMING_DEVICE_ID, ...SIM_HANDOFF });
    store.setJson(ipxeGiveup(OTHER_MAC), { atMs: CHAIN_AT_MS + 1_000, attempts: 5 });
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), makeWait().deps);

    const error = await failure(step.execute(ctx(MEASURED_PAIR)));

    expect(error.outcome).toBe('identity_claimed');
    expect(error.stepResult).toMatchObject({ mac: MAC, claimed_by: CLAIMING_DEVICE_ID });
  });

  it('names both identities when no boot script fetch could be attributed to an unmeasured bmc', async () => {
    const store = new FakeMarkerStore();
    const wait = makeWait({ pollIntervalMs: 20_000 });
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), wait.deps);

    const error = await failure(
      step.execute(
        ctx({ resolve_pxe_macs: { measured: false, macs: [], systemUuid: SYSTEM_UUID, reason: 'no host NIC MAC' } }),
      ),
    );

    expect(error.outcome).toBe('ipxe_no_chain');
    expect(error.reason.detail).toContain(`BMC ${BMC_IP}`);
    expect(error.reason.detail).toContain('no host NIC MAC from Redfish');
    expect(error.reason.detail).toContain(`system UUID ${SYSTEM_UUID}`);
  });

  it('decides PXE-116 ipxe_gave_up on a give-up marker before the deadline', async () => {
    const store = new FakeMarkerStore();
    const wait = makeWait({}, (count) => {
      if (count === 2) store.setJson(ipxeGiveup(MAC), { atMs: wait.now(), attempts: 5 });
    });
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), wait.deps);

    const error = await failure(step.execute(ctx()));

    expect(error.outcome).toBe('ipxe_gave_up');
    expect(error.reason).toEqual({ code: 'PXE-116', stage: 'chain', detail: expect.stringContaining('5 attempt(s)') });
    expect(error.stepResult['attempts']).toBe(5);
    expect(wait.sleeps).toHaveLength(2);
  });

  it('completes on the second mac when the first gave up and the second fetched the boot script', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeGiveup(MAC), { atMs: CHAIN_AT_MS - 1_000, attempts: 5 });
    store.setJson(ipxeChainHit(OTHER_MAC), { atMs: CHAIN_AT_MS, deviceId: DEVICE_ID, ...handoff('static') });
    const step = new WaitForIpxeChainStep(new BootMarkerReader(store), makeWait().deps);

    const result = await step.execute(ctx(MEASURED_PAIR));

    expect(result).toMatchObject({ chained: true, mac: OTHER_MAC, at_ms: CHAIN_AT_MS, pending: false });
  });

  it('ends as PlanCancelled within one poll of the hub cancelling the plan', async () => {
    const wait = makeWait({}, (count) => {
      if (count === 2 && wait.plan.current) wait.plan.current = { ...wait.plan.current, status: JobStatus.CANCELLED };
    });
    const step = new WaitForIpxeChainStep(new BootMarkerReader(new FakeMarkerStore()), wait.deps);

    await expect(step.execute(ctx())).rejects.toBeInstanceOf(PlanCancelled);
    expect(wait.sleeps).toHaveLength(2);
  });

  it('skips when the device is not network booting', async () => {
    const step = new WaitForIpxeChainStep(new BootMarkerReader(new FakeMarkerStore()), makeWait().deps);

    expect(await step.execute(makeCtx({ payload: { boot_device: 'disk' } }))).toEqual({
      skipped: true,
      reason: 'Device is not network booting (boot_device=disk)',
    });
  });
});
