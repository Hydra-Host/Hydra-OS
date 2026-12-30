import { describe, expect, it, vi } from 'vitest';

import type { BootHandoff } from '../../common/redis/boot-markers.schema';
import { deviceRecordSchema, type DeviceRecord } from '../../device-record/device-record.schema';
import { ResolveOutcome } from '../../device-record/device-record.service';
import { logWarning } from '../../logger/logger.service';
import { makePlan } from '../../saga-framework/__test__/saga-harness';
import { JobStatus } from '../../saga-framework/state.types';

import { decideFlavor, kernelIpFromParams, renderForRecord } from '../chain-decision';
import type { RendererSpy, RenderForRecordContext } from '../chain.types';
import { enrichLiveOsOverrideLookup } from '../enrich-live-os-override';
import type { RenderRequest } from '../ipxe-renderer.helpers';

vi.mock('../../logger/logger.service', () => ({
  logInfo: vi.fn(async () => {}),
  logWarning: vi.fn(async () => {}),
}));

const DEVICE_UUID = '12121212-1212-1212-1212-121212121212';
const STATIC_PARAMS = [
  'ifname=eno1:aa:bb:cc:dd:ee:01',
  'ip=10.20.30.40::10.20.30.1:255.255.255.0:host-x:eno1:none:1.1.1.1:8.8.8.8',
];

function record(overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return deviceRecordSchema.parse({
    id: DEVICE_UUID,
    status: 'inventory',
    role: 'server',
    installed_os: null,
    rescue_os: null,
    platform_tags: [],
    device_type: 'poweredge-r750',
    netplan: null,
    serial_port_recommended: null,
    last_job_id: 'job-1',
    buildarch: 'amd64',
    ...overrides,
  });
}

function renderer(): RendererSpy {
  return {
    render_discovery: async () => 'discovery script',
    render_disk: async () => 'disk script',
    render_unknown: async () => 'unknown script',
    render_retry: async () => 'retry script',
    render_custom: async () => 'custom script',
  };
}

const request: RenderRequest = { platform: 'efi-amd64', buildarch: 'x86_64', mac_address: 'aa:bb:cc:dd:ee:ff' };

function context(overrides: Partial<RenderForRecordContext> = {}): {
  ctx: RenderForRecordContext;
  handoffs: BootHandoff[];
} {
  const handoffs: BootHandoff[] = [];
  const ctx: RenderForRecordContext = {
    record: record(),
    request,
    jobId: '',
    discoveryFlavors: ['light', 'full'],
    inventoryAllowed: true,
    renderer: renderer(),
    onHandoff: (handoff) => handoffs.push(handoff),
    ...overrides,
  };
  return { ctx, handoffs };
}

describe('decideFlavor', () => {
  const BOTH = ['light', 'full'] as const;

  it('serves the lone configured flavor and says so', () => {
    expect(decideFlavor('brokkr-live-light', 'zone', ['light'], false)).toEqual({
      flavor: 'light',
      flavorReason: 'single-flavor',
    });
    expect(decideFlavor(null, null, ['light'], true)).toEqual({ flavor: 'light', flavorReason: 'single-flavor' });
  });

  it('names the flavor the live OS wanted when the zone controller does not sync it', () => {
    expect(decideFlavor('brokkr-live', 'server', ['light'], false)).toEqual({
      flavor: 'light',
      flavorReason: 'single-flavor',
      wantedFlavor: 'full',
    });
    expect(decideFlavor('brokkr-live-light', 'zone', ['full'], false)).toEqual({
      flavor: 'full',
      flavorReason: 'single-flavor',
      wantedFlavor: 'light',
    });
  });

  it('takes the flavor of the published live OS and names the setting that chose it', () => {
    expect(decideFlavor('brokkr-live-light', 'zone', BOTH, false)).toEqual({ flavor: 'light', flavorReason: 'zone' });
    expect(decideFlavor('brokkr-live', 'server', BOTH, false)).toEqual({ flavor: 'full', flavorReason: 'server' });
    expect(decideFlavor('brokkr-live-light', 'commission', BOTH, true)).toEqual({
      flavor: 'light',
      flavorReason: 'commission',
    });
  });

  it('keeps the slug but reads a missing or unknown source as the default reason', () => {
    expect(decideFlavor('brokkr-live-light', null, BOTH, false)).toEqual({ flavor: 'light', flavorReason: 'default' });
    expect(decideFlavor('brokkr-live-light', 'tenant', BOTH, false)).toEqual({
      flavor: 'light',
      flavorReason: 'default',
    });
  });

  it('boots the default live OS when the record names none or an unknown slug', () => {
    expect(decideFlavor(null, null, BOTH, false)).toEqual({ flavor: 'full', flavorReason: 'default' });
    expect(decideFlavor('ubuntu-rescue-os', 'server', BOTH, false)).toEqual({
      flavor: 'full',
      flavorReason: 'default',
    });
  });

  it('names the placeholder path when the hub had no real record', () => {
    expect(decideFlavor(null, null, BOTH, true)).toEqual({ flavor: 'full', flavorReason: 'placeholder' });
  });

  it('lets an enrich override win over the record when both flavors are synced', () => {
    expect(decideFlavor('brokkr-live', 'zone', BOTH, true, 'brokkr-live-light')).toEqual({
      flavor: 'light',
      flavorReason: 'enrich-override',
    });
    expect(decideFlavor(null, null, ['full'], true, 'brokkr-live-light')).toEqual({
      flavor: 'full',
      flavorReason: 'single-flavor',
    });
    expect(decideFlavor('brokkr-live', 'zone', BOTH, true, 'ubuntu-rescue-os')).toEqual({
      flavor: 'full',
      flavorReason: 'zone',
    });
  });
});

describe('kernelIpFromParams', () => {
  it('reads the address out of the casper ip parameter', () => {
    expect(kernelIpFromParams(STATIC_PARAMS)).toBe('10.20.30.40');
  });

  it('is null without an ip parameter or with an empty address', () => {
    expect(kernelIpFromParams(['ifname=eno1:aa:bb:cc:dd:ee:01'])).toBeNull();
    expect(kernelIpFromParams(['ip=::10.20.30.1:255.255.255.0'])).toBeNull();
  });
});

describe('renderForRecord boot handoff', () => {
  it('records a static handoff with the kernel ip, the casper count and the job for a known device', async () => {
    const { ctx, handoffs } = context({
      getKernelNetworkParams: () => ({ params: STATIC_PARAMS, mode: 'static' }),
    });

    await renderForRecord(ctx);

    expect(handoffs).toEqual([
      {
        flavor: 'full',
        flavorReason: 'default',
        kernelNetwork: 'static',
        kernelIp: '10.20.30.40',
        casperParams: 2,
        jobId: 'job-1',
      },
    ]);
  });

  it('records the wildcard dhcp fallback with no kernel ip for a placeholder device', async () => {
    const { ctx, handoffs } = context({
      record: record({ is_placeholder: true, last_job_id: null }),
      getKernelNetworkParams: () => ({ params: [], mode: 'dhcp-fallback' }),
    });

    await renderForRecord(ctx);

    expect(handoffs).toEqual([
      {
        flavor: 'full',
        flavorReason: 'placeholder',
        kernelNetwork: 'dhcp-fallback',
        kernelIp: null,
        casperParams: 0,
        jobId: null,
      },
    ]);
  });

  it("records the light image the record's live OS names", async () => {
    const { ctx, handoffs } = context({
      record: record({ live_os: 'brokkr-live-light', live_os_source: 'server' }),
      getKernelNetworkParams: () => ({ params: [], mode: 'dhcp' }),
    });

    await renderForRecord(ctx);

    expect(handoffs[0]).toMatchObject({ flavor: 'light', flavorReason: 'server', kernelNetwork: 'dhcp' });
  });

  it("records the zone as the reason when the zone's live OS setting chose the image", async () => {
    const { ctx, handoffs } = context({
      record: record({ live_os: 'brokkr-live-light', live_os_source: 'zone' }),
      getKernelNetworkParams: () => ({ params: [], mode: 'dhcp' }),
    });

    await renderForRecord(ctx);

    expect(handoffs[0]).toMatchObject({ flavor: 'light', flavorReason: 'zone' });
  });

  it('records the wanted flavor when the zone controller syncs only the other one', async () => {
    const { ctx, handoffs } = context({
      record: record({ live_os: 'brokkr-live', live_os_source: 'server' }),
      discoveryFlavors: ['light'],
      getKernelNetworkParams: () => ({ params: [], mode: 'dhcp' }),
    });

    await renderForRecord(ctx);

    expect(handoffs[0]).toMatchObject({ flavor: 'light', flavorReason: 'single-flavor', wantedFlavor: 'full' });
  });

  it('names the triggered plan in the handoff when the chain arrived without a job id', async () => {
    const { ctx, handoffs } = context({
      record: record({ last_job_id: null }),
      getKernelNetworkParams: () => ({ params: [], mode: 'dhcp-fallback' }),
      triggerInventoryCollection: async () => 'plan-9',
    });

    await renderForRecord(ctx);

    expect(handoffs[0]).toMatchObject({ kernelNetwork: 'dhcp-fallback', jobId: 'plan-9' });
  });

  it('keeps the hub job id in the handoff over the plan the chain triggered', async () => {
    const { ctx, handoffs } = context({ triggerInventoryCollection: async () => 'plan-9' });

    await renderForRecord(ctx);

    expect(handoffs[0]?.jobId).toBe('job-1');
  });

  it('records a null job when the chain had none and the trigger did not enqueue', async () => {
    const { ctx, handoffs } = context({
      record: record({ last_job_id: null }),
      triggerInventoryCollection: async () => null,
    });

    await renderForRecord(ctx);

    expect(handoffs[0]?.jobId).toBeNull();
  });

  it('records a null job when the trigger throws', async () => {
    const warn = vi.fn(async () => undefined);
    const { ctx, handoffs } = context({
      record: record({ last_job_id: null }),
      triggerInventoryCollection: async () => {
        throw new Error('queue gone');
      },
      inventoryTriggerLogger: { warn },
    });

    await renderForRecord(ctx);

    expect(handoffs[0]?.jobId).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('queue gone'), expect.anything());
  });

  it('records a dhcp handoff with no job for a machine the hub does not know', async () => {
    const { ctx, handoffs } = context({ record: ResolveOutcome.UNKNOWN, pendingRegistered: true });

    await renderForRecord(ctx);

    expect(handoffs).toEqual([
      {
        flavor: 'full',
        flavorReason: 'placeholder',
        kernelNetwork: 'dhcp',
        kernelIp: null,
        casperParams: 0,
        jobId: null,
      },
    ]);
  });

  it('records no handoff when the device boots from disk', async () => {
    const { ctx, handoffs } = context({ record: record({ installed_os: 'ubuntu-22.04' }) });

    const script = await renderForRecord(ctx);

    expect(script).toBe('disk script');
    expect(handoffs).toEqual([]);
  });

  it('records no handoff when the render throws', async () => {
    const failing = renderer();
    failing.render_discovery = async () => {
      throw new Error('template broken');
    };
    const { ctx, handoffs } = context({ renderer: failing });

    await expect(renderForRecord(ctx)).rejects.toThrow('template broken');

    expect(handoffs).toEqual([]);
  });

  it('boots the live OS an enrich recorded for the normalized request mac', async () => {
    const liveOsOverrideLookup = vi.fn(async () => 'brokkr-live-light');
    const { ctx, handoffs } = context({
      request: { ...request, mac_address: 'AA-BB-CC-DD-EE-FF' },
      record: record({ live_os: 'brokkr-live', live_os_source: 'zone' }),
      liveOsOverrideLookup,
    });

    await renderForRecord(ctx);

    expect(liveOsOverrideLookup).toHaveBeenCalledWith('aa:bb:cc:dd:ee:ff', '');
    expect(handoffs[0]).toMatchObject({ flavor: 'light', flavorReason: 'enrich-override' });
  });

  it('boots the enrich live OS for a machine the hub does not know', async () => {
    const { ctx, handoffs } = context({
      record: ResolveOutcome.UNKNOWN,
      pendingRegistered: true,
      liveOsOverrideLookup: async () => 'brokkr-live-light',
    });

    await renderForRecord(ctx);

    expect(handoffs[0]).toMatchObject({ flavor: 'light', flavorReason: 'enrich-override' });
  });

  it("warns and keeps the record's live OS when the enrich lookup fails", async () => {
    const { ctx, handoffs } = context({
      record: record({ live_os: 'brokkr-live-light', live_os_source: 'server' }),
      liveOsOverrideLookup: async () => {
        throw new Error('redis away');
      },
    });

    await renderForRecord(ctx);

    expect(handoffs[0]).toMatchObject({ flavor: 'light', flavorReason: 'server' });
    expect(logWarning).toHaveBeenCalledWith(expect.stringContaining('redis away'), expect.anything());
  });

  it("boots the record's live OS once the enrich plan that wrote the override has ended", async () => {
    const { ctx, handoffs } = context({
      record: record({ live_os: 'brokkr-live', live_os_source: 'server' }),
      liveOsOverrideLookup: enrichLiveOsOverrideLookup(
        { get: async () => JSON.stringify({ liveOs: 'brokkr-live-light', planId: 'plan-7' }) },
        () => ({ getPlan: async () => makePlan([], { plan_id: 'plan-7', status: JobStatus.COMPLETED }) }),
      ),
    });

    await renderForRecord(ctx);

    expect(handoffs[0]).toMatchObject({ flavor: 'full', flavorReason: 'server' });
  });

  it("warns and keeps the record's live OS when the stored enrich override is malformed", async () => {
    const { ctx, handoffs } = context({
      record: record({ live_os: 'brokkr-live', live_os_source: 'server' }),
      liveOsOverrideLookup: enrichLiveOsOverrideLookup(
        { get: async () => JSON.stringify({ liveOs: 'ubuntu-rescue-os', planId: 'plan-7' }) },
        () => ({ getPlan: async () => makePlan([], { plan_id: 'plan-7', status: JobStatus.RUNNING }) }),
      ),
    });

    await renderForRecord(ctx);

    expect(handoffs[0]).toMatchObject({ flavor: 'full', flavorReason: 'server' });
    expect(logWarning).toHaveBeenCalledWith(expect.stringContaining('liveOs'), expect.anything());
  });
});

describe('renderForRecord serial console', () => {
  it.each([true, false])('hands the record purge_ttys=%s to the discovery renderer', async (purgeTtys) => {
    const calls: Record<string, unknown>[] = [];
    const spy = renderer();
    spy.render_discovery = async (kwargs) => {
      calls.push(kwargs);
      return 'discovery script';
    };
    const { ctx } = context({ record: record({ purge_ttys: purgeTtys }), renderer: spy });

    await renderForRecord(ctx);

    expect(calls[0]).toMatchObject({ purge_ttys: purgeTtys });
  });
});
