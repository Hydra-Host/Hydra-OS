import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { discoveryPending, ipxeChainHit } from '../../common/redis/hub-wire-keys';
import { lookupKey } from '../../device-record/device-record.service';
import { clearZoneCrypto, installZoneCrypto } from '../../oob/steps/__test__/sealed-bmc.testutil';
import { BootMarkerReader } from '../boot-marker-reader';
import {
  NULL_LIVE_OS_OVERRIDE_WRITER,
  ResolvePxeMacsStep,
  type HostNicProbeFactory,
} from '../steps/resolve-pxe-macs.step';

import {
  BMC_IP,
  CLAIMING_DEVICE_ID,
  DEVICE_ID,
  failure,
  FakeMarkerStore,
  MAC,
  makeCtx,
  POWERED_ON_AT_MS,
  recordDevice,
  SYSTEM_UUID,
} from './boot-watch.testutil';

const SWAPPED_SYSTEM_UUID = '56ba2498-b5e2-ac5a-a051-9c545ac4df92';

beforeEach(installZoneCrypto);
afterEach(clearZoneCrypto);

function makeLogger() {
  return { info: vi.fn(async () => {}), warning: vi.fn(async () => {}), error: vi.fn(async () => {}) };
}

function makeProbe(macs: string[] | Error, tag = 'dell.idrac9.r750', systemUuid: string | null = null) {
  const discover = vi.fn(async () => {});
  const findHostNicMacs = vi.fn(async () => {
    if (macs instanceof Error) throw macs;
    return macs;
  });
  const findSystemUuid = vi.fn(async () => systemUuid);
  const factory: HostNicProbeFactory & { create: ReturnType<typeof vi.fn> } = {
    create: vi.fn(() => ({ discover, findHostNicMacs, findSystemUuid, tag: () => tag })),
  };
  return { factory, discover, findHostNicMacs };
}

describe('ResolvePxeMacsStep', () => {
  it('measures the host macs over redfish against the bmc named in the payload', async () => {
    const { factory, discover } = makeProbe([MAC, 'aa:bb:cc:dd:ee:02'], 'dell.idrac9.r750', SYSTEM_UUID);
    const step = new ResolvePxeMacsStep(
      factory,
      new BootMarkerReader(new FakeMarkerStore()),
      makeLogger(),
      NULL_LIVE_OS_OVERRIDE_WRITER,
    );

    const result = await step.execute(makeCtx({ stepName: 'resolve_pxe_macs' }));

    expect(result).toEqual({
      measured: true,
      macs: [MAC, 'aa:bb:cc:dd:ee:02'],
      systemUuid: SYSTEM_UUID,
      source: 'redfish',
      endpointKind: 'systems',
      vendorTag: 'dell.idrac9.r750',
    });
    expect(factory.create).toHaveBeenCalledWith('job-1', 'device-1', expect.objectContaining({ bmcIp: BMC_IP }));
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it('falls back to an earlier boot whose pending facts name this bmc when redfish lists nothing', async () => {
    const store = new FakeMarkerStore();
    store.hashes.set(discoveryPending(MAC), { mac: MAC, ipmi_ip: BMC_IP });
    const { factory } = makeProbe([], 'ami.megarac.generic');
    const step = new ResolvePxeMacsStep(
      factory,
      new BootMarkerReader(store),
      makeLogger(),
      NULL_LIVE_OS_OVERRIDE_WRITER,
    );

    expect(await step.execute(makeCtx())).toEqual({
      measured: true,
      macs: [MAC],
      systemUuid: null,
      source: 'discovery-pending',
      endpointKind: 'none',
      vendorTag: 'ami.megarac.generic',
    });
  });

  it('records the system uuid, canonicalized, when redfish lists no nic and no boot names the machine', async () => {
    const { factory } = makeProbe([], 'ami.megarac.generic', SYSTEM_UUID.toUpperCase());
    const logger = makeLogger();
    const step = new ResolvePxeMacsStep(
      factory,
      new BootMarkerReader(new FakeMarkerStore()),
      logger,
      NULL_LIVE_OS_OVERRIDE_WRITER,
    );

    const result = await step.execute(makeCtx());

    expect(result).toEqual({
      measured: false,
      macs: [],
      systemUuid: SYSTEM_UUID,
      reason: `Redfish (ami.megarac.generic) lists no host NIC MAC; no discovery:pending record names BMC ${BMC_IP} or system UUID ${SYSTEM_UUID}`,
    });
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining(`or system UUID ${SYSTEM_UUID}`), {
      jobId: 'job-1',
    });
  });

  it('attributes an earlier boot by its system uuid on a retry when no pending record names the bmc', async () => {
    const store = new FakeMarkerStore();
    store.setJson(ipxeChainHit(MAC), { atMs: POWERED_ON_AT_MS - 600_000, deviceId: null });
    store.hashes.set(discoveryPending(MAC), { mac: MAC, ip: '10.0.1.20', system_uuid: SYSTEM_UUID });
    const { factory } = makeProbe([], 'ami.megarac.generic', SYSTEM_UUID);
    const step = new ResolvePxeMacsStep(
      factory,
      new BootMarkerReader(store),
      makeLogger(),
      NULL_LIVE_OS_OVERRIDE_WRITER,
    );

    expect(await step.execute(makeCtx())).toEqual({
      measured: true,
      macs: [MAC],
      systemUuid: SYSTEM_UUID,
      source: 'discovery-pending',
      endpointKind: 'none',
      vendorTag: 'ami.megarac.generic',
    });
  });

  it('decides PXE-119 identity_claimed before any power step when the hub records the system uuid as another device', async () => {
    const store = new FakeMarkerStore();
    recordDevice(store, CLAIMING_DEVICE_ID, { systemUuid: SYSTEM_UUID });
    const { factory, findHostNicMacs } = makeProbe([MAC], 'dell.idrac9.r750', SYSTEM_UUID);
    const step = new ResolvePxeMacsStep(
      factory,
      new BootMarkerReader(store),
      makeLogger(),
      NULL_LIVE_OS_OVERRIDE_WRITER,
    );

    const error = await failure(step.execute(makeCtx({ stepName: 'resolve_pxe_macs', stepResults: {} })));

    expect(error.outcome).toBe('identity_claimed');
    expect(error.reason).toEqual({
      code: 'PXE-119',
      stage: 'chain',
      detail: `the hub still records system UUID ${SYSTEM_UUID}, which BMC ${BMC_IP} reports, as device ${CLAIMING_DEVICE_ID}; a network boot would be served as that device instead of being discovered`,
    });
    expect(error.stepResult).toEqual({
      claimed_by: CLAIMING_DEVICE_ID,
      system_uuid: SYSTEM_UUID,
      outcome: 'identity_claimed',
      reason: error.reason,
    });
    expect(findHostNicMacs).not.toHaveBeenCalled();
  });

  it('decides identity_claimed through the byte-swapped pointer', async () => {
    const store = new FakeMarkerStore();
    recordDevice(store, CLAIMING_DEVICE_ID, { systemUuid: SWAPPED_SYSTEM_UUID });
    const { factory } = makeProbe([MAC], 'dell.idrac9.r750', SYSTEM_UUID.toUpperCase());
    const step = new ResolvePxeMacsStep(
      factory,
      new BootMarkerReader(store),
      makeLogger(),
      NULL_LIVE_OS_OVERRIDE_WRITER,
    );

    const error = await failure(step.execute(makeCtx({ stepName: 'resolve_pxe_macs', stepResults: {} })));

    expect(error.reason.code).toBe('PXE-119');
    expect(error.stepResult).toMatchObject({ claimed_by: CLAIMING_DEVICE_ID, system_uuid: SYSTEM_UUID });
  });

  it.each([
    ["the plan's own device", (store: FakeMarkerStore) => recordDevice(store, DEVICE_ID, { systemUuid: SYSTEM_UUID })],
    [
      'a placeholder',
      (store: FakeMarkerStore) =>
        recordDevice(store, CLAIMING_DEVICE_ID, { placeholder: true, systemUuid: SYSTEM_UUID }),
    ],
    [
      'a pointer without a record',
      (store: FakeMarkerStore) => store.strings.set(lookupKey('system_uuid', SYSTEM_UUID), CLAIMING_DEVICE_ID),
    ],
  ])('keeps the normal result when the system uuid names %s', async (_label, seed) => {
    const store = new FakeMarkerStore();
    seed(store);
    const { factory } = makeProbe([MAC], 'dell.idrac9.r750', SYSTEM_UUID);
    const logger = makeLogger();
    const step = new ResolvePxeMacsStep(factory, new BootMarkerReader(store), logger, NULL_LIVE_OS_OVERRIDE_WRITER);

    expect(await step.execute(makeCtx())).toEqual({
      measured: true,
      macs: [MAC],
      systemUuid: SYSTEM_UUID,
      source: 'redfish',
      endpointKind: 'systems',
      vendorTag: 'dell.idrac9.r750',
    });
    expect(logger.warning).not.toHaveBeenCalled();
  });

  it('warns and keeps resolving when the claim read fails', async () => {
    const store = new FakeMarkerStore();
    store.failing = new Error('redis away');
    const { factory } = makeProbe([MAC], 'dell.idrac9.r750', SYSTEM_UUID);
    const logger = makeLogger();
    const step = new ResolvePxeMacsStep(factory, new BootMarkerReader(store), logger, NULL_LIVE_OS_OVERRIDE_WRITER);

    expect(await step.execute(makeCtx())).toMatchObject({ measured: true, macs: [MAC], source: 'redfish' });
    expect(logger.warning).toHaveBeenCalledTimes(1);
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining('redis away'), { jobId: 'job-1' });
  });

  it('does not fail on an unmodeled vendor: a failed walk with no pending record is measured false with the reason', async () => {
    const { factory } = makeProbe(new Error('404 EthernetInterfaces'));
    const logger = makeLogger();
    const step = new ResolvePxeMacsStep(
      factory,
      new BootMarkerReader(new FakeMarkerStore()),
      logger,
      NULL_LIVE_OS_OVERRIDE_WRITER,
    );

    const result = await step.execute(makeCtx());

    expect(result).toEqual({
      measured: false,
      macs: [],
      systemUuid: null,
      reason: expect.stringContaining('404 EthernetInterfaces'),
    });
    expect(result.measured === false && result.reason).toContain(`no discovery:pending record names BMC ${BMC_IP}`);
    expect(logger.warning).toHaveBeenCalledTimes(1);
  });

  it('reports a pending read failure instead of throwing', async () => {
    const store = new FakeMarkerStore();
    store.failing = new Error('redis away');
    const { factory } = makeProbe([]);
    const step = new ResolvePxeMacsStep(
      factory,
      new BootMarkerReader(store),
      makeLogger(),
      NULL_LIVE_OS_OVERRIDE_WRITER,
    );

    expect(await step.execute(makeCtx())).toEqual({
      measured: false,
      macs: [],
      systemUuid: null,
      reason: expect.stringContaining('redis away'),
    });
  });

  it('records the enrich live OS with its plan for every resolved MAC', async () => {
    const { factory } = makeProbe([MAC, 'aa:bb:cc:dd:ee:02']);
    const liveOsOverride = { write: vi.fn(async () => {}), clear: vi.fn(async () => {}) };
    const step = new ResolvePxeMacsStep(
      factory,
      new BootMarkerReader(new FakeMarkerStore()),
      makeLogger(),
      liveOsOverride,
    );

    await step.execute(makeCtx({ payload: { ...makeCtx().payload, live_os: 'brokkr-live-light' } }));

    const override = { liveOs: 'brokkr-live-light', planId: 'plan-1' };
    expect(liveOsOverride.write).toHaveBeenCalledWith(MAC, override);
    expect(liveOsOverride.write).toHaveBeenCalledWith('aa:bb:cc:dd:ee:02', override);
    expect(liveOsOverride.clear).not.toHaveBeenCalled();
  });

  it('clears the override for every resolved MAC when the payload names no live OS', async () => {
    const { factory } = makeProbe([MAC, 'aa:bb:cc:dd:ee:02']);
    const liveOsOverride = { write: vi.fn(async () => {}), clear: vi.fn(async () => {}) };
    const step = new ResolvePxeMacsStep(
      factory,
      new BootMarkerReader(new FakeMarkerStore()),
      makeLogger(),
      liveOsOverride,
    );

    await step.execute(makeCtx());

    expect(liveOsOverride.write).not.toHaveBeenCalled();
    expect(liveOsOverride.clear).toHaveBeenCalledWith(MAC);
    expect(liveOsOverride.clear).toHaveBeenCalledWith('aa:bb:cc:dd:ee:02');
  });

  it('warns and keeps the measured result when the enrich live OS cannot be recorded', async () => {
    const { factory } = makeProbe([MAC]);
    const logger = makeLogger();
    const liveOsOverride = {
      write: vi.fn(async () => {
        throw new Error('redis away');
      }),
      clear: vi.fn(async () => {}),
    };
    const step = new ResolvePxeMacsStep(factory, new BootMarkerReader(new FakeMarkerStore()), logger, liveOsOverride);

    const result = await step.execute(makeCtx({ payload: { ...makeCtx().payload, live_os: 'brokkr-live-light' } }));

    expect(result).toMatchObject({ measured: true, macs: [MAC], source: 'redfish' });
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining('redis away'), { jobId: 'job-1' });
  });
});
