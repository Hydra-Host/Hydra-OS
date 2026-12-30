import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dhcpPxeDecision, discoveryPending, ipxeChainHit } from '../../common/redis/hub-wire-keys';
import { clearZoneCrypto, installZoneCrypto } from '../../oob/steps/__test__/sealed-bmc.testutil';
import { PlanCancelled } from '../../saga-framework/saga-runner.service';
import { JobStatus } from '../../saga-framework/state.types';
import { BootMarkerReader } from '../boot-marker-reader';
import { WaitForDhcpOfferStep } from '../steps/wait-for-dhcp-offer.step';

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
const MEASURED_WITH_UUID = {
  resolve_pxe_macs: { measured: true, macs: [MAC], systemUuid: SYSTEM_UUID, source: 'redfish' },
};
const MEASURED_PAIR = { resolve_pxe_macs: { measured: true, macs: [MAC, OTHER_MAC], source: 'redfish' } };
const UNMEASURED = { resolve_pxe_macs: { measured: false, macs: [], reason: 'unmodeled vendor' } };
const UNMEASURED_WITH_UUID = {
  resolve_pxe_macs: { measured: false, macs: [], systemUuid: SYSTEM_UUID, reason: 'Redfish lists no host NIC MAC' },
};
const POWER_ON = { verify_power_on: { verified: true, powered_on_at_ms: POWERED_ON_AT_MS } };
const BUDGET_MS = 300_000;

beforeEach(installZoneCrypto);
afterEach(clearZoneCrypto);

function makePower(state = 'on') {
  const powerStatus = vi.fn(async () => state);
  return { factory: { create: vi.fn(async () => ({ powerStatus })) }, powerStatus };
}

describe('WaitForDhcpOfferStep', () => {
  it('completes on a zone-controller decision for a measured mac and publishes the 300 s deadline', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('offered', POWERED_ON_AT_MS + 5_000, 'PROXY'));
    const wait = makeWait();
    const publishDeadline = vi.fn(async () => {});
    const start = wait.now();
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const result = await step.execute(makeCtx({ stepResults: { ...POWER_ON, ...MEASURED }, publishDeadline }));

    expect(result).toEqual({
      heard: true,
      mac: MAC,
      at_ms: POWERED_ON_AT_MS + 5_000,
      outcome: 'offered',
      mode: 'PROXY',
    });
    expect(publishDeadline).toHaveBeenCalledWith({ deadline_at_ms: start + BUDGET_MS, budget_ms: BUDGET_MS });
  });

  it('completes on a lease granted between the power-on command and the verified power-on', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('leased', POWERED_ON_AT_MS - 3_000, 'AUTHORITATIVE'));
    const wait = makeWait();
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);
    const stepResults = {
      power_on: { power_state: 'on', powered_on_at_ms: POWERED_ON_AT_MS - 10_000 },
      ...POWER_ON,
      ...MEASURED,
    };

    const result = await step.execute(makeCtx({ stepResults }));

    expect(result).toEqual({
      heard: true,
      mac: MAC,
      at_ms: POWERED_ON_AT_MS - 3_000,
      outcome: 'leased',
      mode: 'AUTHORITATIVE',
    });
    expect(wait.sleeps).toEqual([]);
  });

  it('ignores a decision from before power-on and raises PXE-111 pxe_silent for a measured mac at the deadline', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('offered', POWERED_ON_AT_MS - 60_000));
    const wait = makeWait({ pollIntervalMs: 15_000 });
    const start = wait.now();
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const error = await failure(step.execute(makeCtx({ stepResults: { ...POWER_ON, ...MEASURED } })));

    expect(error.outcome).toBe('pxe_silent');
    expect(error.reason.code).toBe('PXE-111');
    expect(error.reason.stage).toBe('chain');
    expect(error.stepResult).toEqual({ heard: false, macs: [MAC], outcome: 'pxe_silent', reason: error.reason });
    expect(wait.now() - start).toBe(BUDGET_MS);
  });

  it('returns the pxe_silent deadline from advise as an advisory step result', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('offered', POWERED_ON_AT_MS - 60_000));
    const wait = makeWait({ pollIntervalMs: 15_000 });
    const attachWarning = vi.fn();
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const result = await step.advise(makeCtx({ stepResults: { ...POWER_ON, ...MEASURED }, attachWarning }));

    expect(result).toMatchObject({
      heard: false,
      macs: [MAC],
      outcome: 'pxe_silent',
      reason: { code: 'PXE-111', stage: 'chain' },
      advisory: true,
    });
    expect(attachWarning).toHaveBeenCalledWith(expect.objectContaining({ code: 'PXE-111' }));
    expect(wait.logger.warning).toHaveBeenCalledWith(
      expect.stringContaining('wait_for_dhcp_offer ended without confirming the boot'),
      { jobId: 'job-1' },
    );
  });

  it('returns pxe_silent from advise for a known device attributed by its earlier chain marker', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { atMs: POWERED_ON_AT_MS - 86_000_000, deviceId: DEVICE_ID });
    const wait = makeWait({ pollIntervalMs: 15_000 });
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const result = await step.advise(
      makeCtx({ stepResults: { live_reboot_verify_power_on: { verified: true, powered_on_at_ms: POWERED_ON_AT_MS } } }),
    );

    expect(result).toMatchObject({
      heard: false,
      macs: [MAC],
      outcome: 'pxe_silent',
      reason: { code: 'PXE-111', stage: 'chain' },
      advisory: true,
    });
  });

  it('raises PXE-107 pxe_unattributed with the zone count when the macs were never measured', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(dhcpPxeDecision('aa:bb:cc:dd:ee:07'), decisionHash('offered', POWERED_ON_AT_MS + 1_000));
    store.hashes.set(
      dhcpPxeDecision('aa:bb:cc:dd:ee:08'),
      decisionHash('leased', POWERED_ON_AT_MS + 2_000, 'AUTHORITATIVE'),
    );
    store.hashes.set(dhcpPxeDecision('aa:bb:cc:dd:ee:09'), decisionHash('offered', POWERED_ON_AT_MS - 2_000));
    const wait = makeWait({ pollIntervalMs: 15_000 });
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const error = await failure(step.execute(makeCtx({ stepResults: { ...POWER_ON, ...UNMEASURED } })));

    expect(error.outcome).toBe('pxe_unattributed');
    expect(error.reason.code).toBe('PXE-107');
    expect(error.reason.detail).toContain(`BMC ${BMC_IP}`);
    expect(error.reason.detail).toContain(
      'no host NIC MAC from Redfish and no boot since power-on carried its system UUID (Redfish reports none)',
    );
    expect(error.reason.detail).toContain('2 MAC(s)');
    expect(error.reason.detail).not.toContain('the one PXE request');
    expect(error.stepResult['zone_requests']).toBe(2);
  });

  it('names the one foreign boot in the pxe_unattributed detail when the zone controller resolved it to a real device', async () => {
    const store = new FakeMarkerStore();
    recordDevice(store, CLAIMING_DEVICE_ID);
    store.hashes.set(dhcpPxeDecision(OTHER_MAC), decisionHash('leased', POWERED_ON_AT_MS + 2_000, 'AUTHORITATIVE'));
    store.setJson(ipxeChainHit(OTHER_MAC), {
      atMs: POWERED_ON_AT_MS + 3_000,
      deviceId: CLAIMING_DEVICE_ID,
      ...SIM_HANDOFF,
    });
    const wait = makeWait({ pollIntervalMs: 15_000 });
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const error = await failure(step.execute(makeCtx({ stepResults: { ...POWER_ON, ...UNMEASURED } })));

    expect(error.outcome).toBe('pxe_unattributed');
    expect(error.reason.code).toBe('PXE-107');
    expect(error.reason.detail).toContain('1 MAC(s)');
    expect(error.reason.detail).toContain(
      `; the one PXE request in the window came from ${OTHER_MAC}, which the zone controller resolved to device ${CLAIMING_DEVICE_ID}`,
    );
    expect(error.stepResult['zone_requests']).toBe(1);
  });

  it('gives no foreign-boot hint when the one boot was served as a placeholder', async () => {
    const store = new FakeMarkerStore();
    recordDevice(store, 'device-3', { placeholder: true });
    store.hashes.set(dhcpPxeDecision(OTHER_MAC), decisionHash('leased', POWERED_ON_AT_MS + 2_000, 'AUTHORITATIVE'));
    store.setJson(ipxeChainHit(OTHER_MAC), { atMs: POWERED_ON_AT_MS + 3_000, deviceId: 'device-3' });
    const wait = makeWait({ pollIntervalMs: 15_000 });
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const error = await failure(step.execute(makeCtx({ stepResults: { ...POWER_ON, ...UNMEASURED } })));

    expect(error.outcome).toBe('pxe_unattributed');
    expect(error.reason.detail).toContain('1 MAC(s)');
    expect(error.reason.detail).not.toContain('the one PXE request');
  });

  it('decides PXE-119 identity_claimed within one poll of a chain marker naming the device the system uuid points at', async () => {
    const store = new FakeMarkerStore();
    recordDevice(store, CLAIMING_DEVICE_ID, { systemUuid: SYSTEM_UUID });
    const wait = makeWait({ pollIntervalMs: 3_500 }, (count) => {
      if (count !== 2) return;
      store.hashes.set(dhcpPxeDecision(MAC), decisionHash('leased', wait.now(), 'AUTHORITATIVE'));
      store.setJson(ipxeChainHit(MAC), { atMs: wait.now() + 300, deviceId: CLAIMING_DEVICE_ID, ...SIM_HANDOFF });
    });
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const error = await failure(step.execute(makeCtx({ stepResults: { ...POWER_ON, ...UNMEASURED_WITH_UUID } })));

    expect(error.outcome).toBe('identity_claimed');
    expect(error.reason).toEqual({
      code: 'PXE-119',
      stage: 'chain',
      detail: `the hub still records system UUID ${SYSTEM_UUID}, which BMC ${BMC_IP} reports, as device ${CLAIMING_DEVICE_ID}; the PXE boot from ${MAC} at ${new Date(POWERED_ON_AT_MS + 17_300).toISOString()} was served as that device and wrote no discovery:pending record`,
    });
    expect(error.stepResult).toEqual({
      heard: true,
      mac: MAC,
      at_ms: POWERED_ON_AT_MS + 17_300,
      claimed_by: CLAIMING_DEVICE_ID,
      system_uuid: SYSTEM_UUID,
      outcome: 'identity_claimed',
      reason: error.reason,
    });
    expect(wait.sleeps).toHaveLength(2);
  });

  it('decides identity_claimed for a measured mac before its chain hit completes the wait', async () => {
    const store = new FakeMarkerStore();
    recordDevice(store, CLAIMING_DEVICE_ID, { systemUuid: SYSTEM_UUID });
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('leased', POWERED_ON_AT_MS + 5_000, 'AUTHORITATIVE'));
    store.setJson(ipxeChainHit(MAC), { atMs: POWERED_ON_AT_MS + 6_000, deviceId: CLAIMING_DEVICE_ID, ...SIM_HANDOFF });
    const wait = makeWait();
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const error = await failure(step.execute(makeCtx({ stepResults: { ...POWER_ON, ...MEASURED_WITH_UUID } })));

    expect(error.outcome).toBe('identity_claimed');
    expect(error.stepResult).toMatchObject({
      mac: MAC,
      at_ms: POWERED_ON_AT_MS + 6_000,
      claimed_by: CLAIMING_DEVICE_ID,
    });
    expect(wait.sleeps).toEqual([]);
  });

  it('still attributes by system uuid when the pointer names a placeholder', async () => {
    const store = new FakeMarkerStore();
    recordDevice(store, 'device-3', { placeholder: true, systemUuid: SYSTEM_UUID });
    const wait = makeWait({}, (count) => {
      if (count !== 2) return;
      store.hashes.set(dhcpPxeDecision(MAC), decisionHash('leased', wait.now() - 500, 'AUTHORITATIVE'));
      store.setJson(ipxeChainHit(MAC), { atMs: wait.now(), deviceId: 'device-3' });
      store.hashes.set(discoveryPending(MAC), { mac: MAC, system_uuid: SYSTEM_UUID });
    });
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const result = await step.execute(makeCtx({ stepResults: { ...POWER_ON, ...UNMEASURED_WITH_UUID } }));

    expect(result).toMatchObject({ heard: true, mac: MAC, outcome: 'leased', mode: 'AUTHORITATIVE' });
    expect(wait.sleeps).toHaveLength(2);
  });

  it('ignores a claimed boot from before power-on and ends pxe_unattributed at the deadline', async () => {
    const store = new FakeMarkerStore();
    recordDevice(store, CLAIMING_DEVICE_ID, { systemUuid: SYSTEM_UUID });
    store.setJson(ipxeChainHit(MAC), { atMs: POWERED_ON_AT_MS - 60_000, deviceId: CLAIMING_DEVICE_ID, ...SIM_HANDOFF });
    const wait = makeWait({ pollIntervalMs: 15_000 });
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const error = await failure(step.execute(makeCtx({ stepResults: { ...POWER_ON, ...UNMEASURED_WITH_UUID } })));

    expect(error.outcome).toBe('pxe_unattributed');
    expect(error.reason.code).toBe('PXE-107');
    expect(error.reason.detail).toContain('0 MAC(s)');
  });

  it('names the system uuid in the pxe_unattributed detail when redfish reported one but no boot carried it', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(OTHER_MAC), { atMs: POWERED_ON_AT_MS + 1_000, deviceId: null });
    store.hashes.set(discoveryPending(OTHER_MAC), {
      mac: OTHER_MAC,
      system_uuid: 'd2b5a268-528c-545c-b85d-2c3982fd6393',
    });
    store.hashes.set(dhcpPxeDecision(OTHER_MAC), decisionHash('leased', POWERED_ON_AT_MS + 500, 'AUTHORITATIVE'));
    const wait = makeWait({ pollIntervalMs: 15_000 });
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const error = await failure(step.execute(makeCtx({ stepResults: { ...POWER_ON, ...UNMEASURED_WITH_UUID } })));

    expect(error.outcome).toBe('pxe_unattributed');
    expect(error.reason.detail).toContain(`no boot since power-on carried its system UUID ${SYSTEM_UUID}`);
    expect(error.reason.detail).toContain('1 MAC(s)');
  });

  it('decides PXE-110 pxe_refused on a refused-allowlist marker before the deadline', async () => {
    const store = new FakeMarkerStore();
    const wait = makeWait({}, () => {
      store.hashes.set(dhcpPxeDecision(MAC), decisionHash('refused-allowlist', wait.now(), 'PROXY'));
    });
    const start = wait.now();
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const error = await failure(step.execute(makeCtx({ stepResults: { ...POWER_ON, ...MEASURED } })));

    expect(error.outcome).toBe('pxe_refused');
    expect(error.reason).toEqual({
      code: 'PXE-110',
      stage: 'chain',
      detail: expect.stringContaining('not in the proxy allowlist'),
    });
    expect(error.stepResult['decision']).toBe('refused-allowlist');
    expect(wait.now() - start).toBe(1_000);
  });

  it('completes on the second mac when the first was refused and the second was offered', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('refused-allowlist', POWERED_ON_AT_MS + 4_000, 'PROXY'));
    store.hashes.set(dhcpPxeDecision(OTHER_MAC), decisionHash('offered', POWERED_ON_AT_MS + 5_000, 'PROXY'));
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, makeWait().deps);

    const result = await step.execute(makeCtx({ stepResults: { ...POWER_ON, ...MEASURED_PAIR } }));

    expect(result).toEqual({
      heard: true,
      mac: OTHER_MAC,
      at_ms: POWERED_ON_AT_MS + 5_000,
      outcome: 'offered',
      mode: 'PROXY',
    });
  });

  it('completes on the second mac when the first was refused and the second fetched the boot script', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('refused-allowlist', POWERED_ON_AT_MS + 4_000, 'PROXY'));
    store.setJson(ipxeChainHit(OTHER_MAC), { atMs: POWERED_ON_AT_MS + 6_000, deviceId: DEVICE_ID });
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, makeWait().deps);

    const result = await step.execute(makeCtx({ stepResults: { ...POWER_ON, ...MEASURED_PAIR } }));

    expect(result).toEqual({ heard: true, mac: OTHER_MAC, at_ms: POWERED_ON_AT_MS + 6_000, outcome: null, mode: null });
  });

  it('fails with the first mac in candidate order once every mac was decided against', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(dhcpPxeDecision(MAC), decisionHash('refused-allowlist', POWERED_ON_AT_MS + 4_000, 'PROXY'));
    store.hashes.set(dhcpPxeDecision(OTHER_MAC), decisionHash('no-subnet', POWERED_ON_AT_MS + 3_000));
    const wait = makeWait();
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const error = await failure(step.execute(makeCtx({ stepResults: { ...POWER_ON, ...MEASURED_PAIR } })));

    expect(error.outcome).toBe('pxe_refused');
    expect(error.reason.code).toBe('PXE-110');
    expect(error.stepResult).toMatchObject({ heard: true, mac: MAC, decision: 'refused-allowlist' });
    expect(wait.sleeps).toEqual([]);
  });

  it('attributes an unmeasured boot once its pending facts name this bmc', async () => {
    const store = new FakeMarkerStore();
    const wait = makeWait({}, (count) => {
      if (count !== 2) return;
      store.setJson(ipxeChainHit(MAC), { atMs: wait.now(), deviceId: null });
      store.hashes.set(discoveryPending(MAC), { mac: MAC, ipmi_ip: BMC_IP });
      store.hashes.set(dhcpPxeDecision(MAC), decisionHash('leased', wait.now() - 500, 'AUTHORITATIVE'));
    });
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const result = await step.execute(makeCtx({ stepResults: { ...POWER_ON, ...UNMEASURED } }));

    expect(result).toMatchObject({ heard: true, mac: MAC, outcome: 'leased', mode: 'AUTHORITATIVE' });
    expect(wait.sleeps).toHaveLength(2);
  });

  it('attributes an unmeasured boot by its system uuid once the pending record follows the lease', async () => {
    const store = new FakeMarkerStore();
    let leasedAtMs = 0;
    const wait = makeWait({}, (count) => {
      if (count === 1) {
        leasedAtMs = wait.now();
        store.hashes.set(dhcpPxeDecision(MAC), decisionHash('leased', leasedAtMs, 'AUTHORITATIVE'));
      }
      if (count === 2) {
        store.setJson(ipxeChainHit(MAC), { atMs: wait.now(), deviceId: null });
        store.hashes.set(discoveryPending(MAC), { mac: MAC, ip: '10.0.1.20', system_uuid: SYSTEM_UUID });
      }
    });
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const result = await step.execute(makeCtx({ stepResults: { ...POWER_ON, ...UNMEASURED_WITH_UUID } }));

    expect(result).toEqual({ heard: true, mac: MAC, at_ms: leasedAtMs, outcome: 'leased', mode: 'AUTHORITATIVE' });
    expect(wait.sleeps).toHaveLength(2);
  });

  it('uses the chain markers of a known device when the saga has no resolve step', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { atMs: POWERED_ON_AT_MS - 86_000_000, deviceId: DEVICE_ID });
    const wait = makeWait({}, (count) => {
      if (count === 1) store.setJson(ipxeChainHit(MAC), { atMs: wait.now(), deviceId: DEVICE_ID });
    });
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(store), null, wait.deps);

    const result = await step.execute(
      makeCtx({ stepResults: { live_reboot_verify_power_on: { verified: true, powered_on_at_ms: POWERED_ON_AT_MS } } }),
    );

    expect(result).toMatchObject({ heard: true, mac: MAC, outcome: null, mode: null });
  });

  it('ends as PlanCancelled within one poll of the hub cancelling the plan', async () => {
    const wait = makeWait({}, (count) => {
      if (count === 3 && wait.plan.current) wait.plan.current = { ...wait.plan.current, status: JobStatus.CANCELLED };
    });
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(new FakeMarkerStore()), null, wait.deps);

    await expect(step.execute(makeCtx({ stepResults: { ...POWER_ON, ...MEASURED } }))).rejects.toBeInstanceOf(
      PlanCancelled,
    );
    expect(wait.sleeps).toHaveLength(3);
  });

  it('decides machine_powered_off when the bmc reports the chassis off', async () => {
    const { factory, powerStatus } = makePower('off');
    const wait = makeWait({ powerProbeIntervalMs: 0 });
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(new FakeMarkerStore()), factory, wait.deps);

    const error = await failure(step.execute(makeCtx({ stepResults: { ...POWER_ON, ...MEASURED } })));

    expect(error.outcome).toBe('machine_powered_off');
    expect(error.reason.code).toBe('PXE-111');
    expect(error.stepResult['power_state']).toBe('off');
    expect(factory.create).toHaveBeenCalledWith('job-1');
    expect(powerStatus).toHaveBeenCalledWith(expect.objectContaining({ bmcIp: BMC_IP }));
  });

  it('logs a failed power probe and keeps waiting', async () => {
    const powerStatus = vi.fn(async () => {
      throw new Error('bmc unreachable');
    });
    const factory = { create: vi.fn(async () => ({ powerStatus })) };
    const wait = makeWait({ powerProbeIntervalMs: 0, pollIntervalMs: 60_000 });
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(new FakeMarkerStore()), factory, wait.deps);

    const error = await failure(step.execute(makeCtx({ stepResults: { ...POWER_ON, ...MEASURED } })));

    expect(error.outcome).toBe('pxe_silent');
    expect(wait.logger.warning).toHaveBeenCalledWith(expect.stringContaining('bmc unreachable'), { jobId: 'job-1' });
  });

  it('skips when the device is not network booting', async () => {
    const wait = makeWait();
    const step = new WaitForDhcpOfferStep(new BootMarkerReader(new FakeMarkerStore()), null, wait.deps);

    expect(await step.execute(makeCtx({ stepResults: { brokkr_live_check: { ready: true } } }))).toEqual({
      skipped: true,
      reason: 'Hydra OS Live already running',
    });
    expect(wait.sleeps).toEqual([]);
  });
});
