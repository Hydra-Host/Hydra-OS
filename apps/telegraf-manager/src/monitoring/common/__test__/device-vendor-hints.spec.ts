import { describe, expect, it, vi } from 'vitest';

import {
  CachingDeviceVendorHints,
  DISCOVERY_EVIDENCE,
  type DeviceVendorHints,
  GpuLayout,
  type VendorHints,
  defaultVendorHints,
} from '../device-vendor-hints';
import { RedfishDeviceVendorHints, type RedfishProbeClient } from '../redfish-device-vendor-hints';

function hints(over: Partial<VendorHints>): VendorHints {
  return { ...defaultVendorHints(), ...over };
}

class SeqInner implements DeviceVendorHints {
  calls = 0;
  constructor(private readonly seq: VendorHints[]) {}
  async get(): Promise<VendorHints> {
    const h = this.seq[Math.min(this.calls, this.seq.length - 1)];
    this.calls += 1;
    return h;
  }
}

describe('CachingDeviceVendorHints', () => {
  it('re-discovers a blank hint after the short negative TTL, picking up a recovered BMC', async () => {
    let now = 0;
    const inner = new SeqInner([defaultVendorHints(), hints({ gpuCount: 8 })]);
    const cache = new CachingDeviceVendorHints(inner, 3600, 60, () => now);

    expect((await cache.get('dev')).gpuCount).toBe(0);
    expect(inner.calls).toBe(1);

    now = 59;
    expect((await cache.get('dev')).gpuCount).toBe(0);
    expect(inner.calls).toBe(1);

    now = 60;
    expect((await cache.get('dev')).gpuCount).toBe(8);
    expect(inner.calls).toBe(2);
  });

  it('caches a populated hint for the full TTL', async () => {
    let now = 0;
    const inner = new SeqInner([hints({ gpuCount: 8 }), defaultVendorHints()]);
    const cache = new CachingDeviceVendorHints(inner, 3600, 60, () => now);

    expect((await cache.get('dev')).gpuCount).toBe(8);
    now = 3599;
    expect((await cache.get('dev')).gpuCount).toBe(8);
    expect(inner.calls).toBe(1);
  });

  it('treats a reachable no-GPU box (drives/NICs present) as populated, not blank', async () => {
    let now = 0;
    const inner = new SeqInner([hints({ drivePaths: ['/d'], nicPaths: ['/n'] }), hints({ gpuCount: 8 })]);
    const cache = new CachingDeviceVendorHints(inner, 3600, 60, () => now);

    await cache.get('dev');
    now = 61;
    await cache.get('dev');
    expect(inner.calls).toBe(1);
  });

  it('keeps an hgx discovery for the full TTL even when no drives or NICs were found', async () => {
    let now = 0;
    const inner = new SeqInner([hints({ gpuChassisIds: ['HGX_GPU_0'] }), defaultVendorHints()]);
    const cache = new CachingDeviceVendorHints(inner, 3600, 60, () => now);

    await cache.get('dev');
    now = 61;
    expect((await cache.get('dev')).gpuChassisIds).toEqual(['HGX_GPU_0']);
    expect(inner.calls).toBe(1);
  });

  it('keeps a supermicro discovery that found only gpu slots for the full TTL', async () => {
    let now = 0;
    const inner = new SeqInner([hints({ gpuSlots: [1, 2] }), defaultVendorHints()]);
    const cache = new CachingDeviceVendorHints(inner, 3600, 60, () => now);

    await cache.get('dev');
    now = 61;
    expect((await cache.get('dev')).gpuSlots).toEqual([1, 2]);
    expect(inner.calls).toBe(1);
  });

  it('runs one discovery for concurrent cold-cache lookups of the same device', async () => {
    const inner = new SeqInner([hints({ gpuCount: 8 })]);
    const cache = new CachingDeviceVendorHints(inner, 3600, 60, () => 0);

    const results = await Promise.all([cache.get('dev'), cache.get('dev'), cache.get('dev')]);
    expect(results.map((h) => h.gpuCount)).toEqual([8, 8, 8]);
    expect(inner.calls).toBe(1);
  });
  it('shares a failed discovery with every waiting caller, then tries again instead of caching the failure', async () => {
    let calls = 0;
    const inner: DeviceVendorHints = {
      get: async () => {
        calls += 1;
        if (calls === 1) throw new Error('bmc down');
        return hints({ gpuCount: 8 });
      },
    };
    const cache = new CachingDeviceVendorHints(inner, 3600, 60, () => 0);

    const first = await Promise.allSettled([cache.get('dev'), cache.get('dev')]);
    expect(first.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect((await cache.get('dev')).gpuCount).toBe(8);
    expect((await cache.get('dev')).gpuCount).toBe(8);
    expect(calls).toBe(2);
  });

  // a countable hint that is neither evidence nor a known follower would silently fall out of the negative ttl
  it('classifies every countable hint as discovery evidence or a hint that only follows evidence', () => {
    const followers = {
      nvswitchChassisIds: 'only listed beside hgx gpu chassis',
      gpuProcessorPaths: 'only found from gpu chassis or a dell gpu count',
      gpuTempSensorPaths: 'only resolved on lenovo with a gpu count',
    };
    const countable = Object.entries(defaultVendorHints())
      .filter(([, value]) => typeof value === 'number' || Array.isArray(value))
      .map(([field]) => field);

    expect(countable.sort()).toEqual([...DISCOVERY_EVIDENCE, ...Object.keys(followers)].sort());
  });
});

describe('RedfishDeviceVendorHints', () => {
  it('returns blank hints when Chassis is unreachable so the short negative TTL applies', async () => {
    const paths: string[] = [];
    const probe: RedfishProbeClient = {
      authRejected: false,
      resetAuth: () => undefined,
      get: async (_ip, path) => {
        paths.push(path);
        return path === '/redfish/v1/' ? { Vendor: 'Supermicro' } : null;
      },
    };

    expect(await new RedfishDeviceVendorHints(probe).get('dev')).toEqual(defaultVendorHints());
    expect(paths).toEqual(['/redfish/v1/', '/redfish/v1/Chassis']);
  });

  it('clears only its own device on the shared probe client before discovery and again once it ends, even when it throws', async () => {
    const resetAuth = vi.fn();
    const quiet: RedfishProbeClient = { authRejected: false, resetAuth, get: async () => null };
    await new RedfishDeviceVendorHints(quiet).get('dev-7');
    expect(resetAuth.mock.calls).toEqual([['dev-7'], ['dev-7']]);

    resetAuth.mockClear();
    const failing: RedfishProbeClient = {
      authRejected: false,
      resetAuth,
      get: async () => {
        throw new Error('socket hang up');
      },
    };
    await expect(new RedfishDeviceVendorHints(failing).get('dev-8')).rejects.toThrow('socket hang up');
    expect(resetAuth.mock.calls).toEqual([['dev-8'], ['dev-8']]);
  });

  it('records the vendor and host system, which decide the sensor list gap and the power state source', async () => {
    const bodies: Record<string, Record<string, unknown>> = {
      '/redfish/v1/': { Vendor: 'Dell' },
      '/redfish/v1/Chassis': { Members: [{ '@odata.id': '/redfish/v1/Chassis/System.Embedded.1' }] },
      '/redfish/v1/Systems': { Members: [{ '@odata.id': '/redfish/v1/Systems/System.Embedded.1' }] },
    };
    const probe: RedfishProbeClient = {
      authRejected: false,
      resetAuth: () => undefined,
      get: async (_ip, path) => bodies[path] ?? null,
    };

    expect(await new RedfishDeviceVendorHints(probe).get('dev')).toMatchObject({
      vendor: 'dell',
      systemPath: '/redfish/v1/Systems/System.Embedded.1',
      baselineChassisId: 'System.Embedded.1',
    });
  });

  // power state and fru identity read the host system, so a bmc whose Systems collection cannot be read still
  // gets a usable path rather than none
  it('falls back to the default system path, still recording the vendor, when no host system is listed', async () => {
    const bodies: Record<string, Record<string, unknown>> = {
      '/redfish/v1/': { Vendor: 'Supermicro' },
      '/redfish/v1/Chassis': { Members: [{ '@odata.id': '/redfish/v1/Chassis/1' }] },
    };
    const probe: RedfishProbeClient = {
      authRejected: false,
      resetAuth: () => undefined,
      get: async (_ip, path) => bodies[path] ?? null,
    };

    expect(await new RedfishDeviceVendorHints(probe).get('dev')).toMatchObject({
      vendor: 'supermicro',
      systemPath: defaultVendorHints().systemPath,
    });
  });

  it('finds an ami hgx host gpus under GraphicsControllers and its drives where they answer, under Storages', async () => {
    const unit = '/redfish/v1/Systems/1/Storages/StorageUnit_0';
    const bodies: Record<string, Record<string, unknown>> = {
      '/redfish/v1/': { Vendor: 'AMI' },
      '/redfish/v1/Chassis': { Members: [{ '@odata.id': '/redfish/v1/Chassis/1' }] },
      '/redfish/v1/Systems': { Members: [{ '@odata.id': '/redfish/v1/Systems/1' }] },
      '/redfish/v1/Systems/1/GraphicsControllers': {
        Members: [
          { '@odata.id': '/redfish/v1/Systems/1/GraphicsControllers/GPU0' },
          { '@odata.id': '/redfish/v1/Systems/1/GraphicsControllers/GPU1' },
        ],
      },
      '/redfish/v1/Systems/1/Storages': { Members: [{ '@odata.id': unit }] },
      [unit]: {
        Drives: [
          { '@odata.id': '/redfish/v1/Chassis/1/Drives/NVME0' },
          { '@odata.id': '/redfish/v1/Chassis/1/Drives/NVME1' },
          { '@odata.id': '/redfish/v1/Chassis/1/Drives/NVME2' },
        ],
      },
      [`${unit}/Drives/NVME0`]: { Id: 'NVME0' },
      '/redfish/v1/Chassis/1/Drives/NVME2': { Id: 'NVME2' },
    };
    const probe: RedfishProbeClient = {
      authRejected: false,
      resetAuth: () => undefined,
      get: async (_ip, path) => bodies[path] ?? null,
    };

    expect(await new RedfishDeviceVendorHints(probe).get('dev')).toMatchObject({
      vendor: 'ami',
      gpuLayout: GpuLayout.GRAPHICS_CONTROLLER,
      gpuCount: 2,
      drivePaths: ['/redfish/v1/Chassis/1/Drives/NVME2', `${unit}/Drives/NVME0`],
    });
  });

  // trimmed from an idrac10 xe9780 (b300 hgx): the idrac passes the hgx topology through, so the
  // hgx layout owns the gpus and the empty Oem/Dell/DellGPUSensors collection is never consulted
  it('detects an idrac10 hgx host as nvidia hgx on the dell vendor, gpus via chassis Links.Processors', async () => {
    const baseboard = '/redfish/v1/Systems/HGX_Baseboard_0';
    const host = '/redfish/v1/Systems/System.Embedded.1';
    const bodies: Record<string, Record<string, unknown>> = {
      '/redfish/v1/': { Vendor: 'Dell', RedfishVersion: '1.24.0' },
      '/redfish/v1/Chassis': {
        Members: [
          { '@odata.id': '/redfish/v1/Chassis/HGX_GPU_0' },
          { '@odata.id': '/redfish/v1/Chassis/HGX_GPU_1' },
          { '@odata.id': '/redfish/v1/Chassis/HGX_GPU_SXM_1' },
          { '@odata.id': '/redfish/v1/Chassis/HGX_GPU_SXM_2' },
          { '@odata.id': '/redfish/v1/Chassis/HGX_NVSwitch_0' },
          { '@odata.id': '/redfish/v1/Chassis/HGX_NVSwitch_1' },
          { '@odata.id': '/redfish/v1/Chassis/System.Embedded.1' },
          { '@odata.id': '/redfish/v1/Chassis/Enclosure.Internal.0-1' },
        ],
      },
      '/redfish/v1/Chassis/HGX_GPU_0': { Links: { Processors: [{ '@odata.id': `${baseboard}/Processors/GPU_0` }] } },
      '/redfish/v1/Chassis/HGX_GPU_1': { Links: { Processors: [{ '@odata.id': `${baseboard}/Processors/GPU_1` }] } },
      '/redfish/v1/Chassis/HGX_GPU_SXM_1': {
        Links: { Processors: [{ '@odata.id': `${baseboard}/Processors/GPU_0` }] },
      },
      '/redfish/v1/Chassis/HGX_GPU_SXM_2': {
        Links: { Processors: [{ '@odata.id': `${baseboard}/Processors/GPU_1` }] },
      },
      '/redfish/v1/Systems': { Members: [{ '@odata.id': baseboard }, { '@odata.id': host }] },
      [`${host}/Processors`]: {
        Members: [
          { '@odata.id': `${host}/Processors/CPU.Socket.1` },
          { '@odata.id': `${host}/Processors/CPU.Socket.0` },
        ],
      },
      [`${host}/EthernetInterfaces`]: { Members: [{ '@odata.id': `${host}/EthernetInterfaces/NIC.Embedded.1-1-1` }] },
      [`${host}/Storage`]: { Members: [{ '@odata.id': `${host}/Storage/AHCI.SL.6-1` }] },
      [`${host}/Storage/AHCI.SL.6-1`]: { Drives: [{ '@odata.id': `${host}/Storage/AHCI.SL.6-1/Drives/Disk.0` }] },
    };
    const probe: RedfishProbeClient = {
      authRejected: false,
      resetAuth: () => undefined,
      get: async (_ip, path) => bodies[path] ?? null,
    };

    expect(await new RedfishDeviceVendorHints(probe).get('dev')).toMatchObject({
      vendor: 'dell',
      baselineChassisId: 'System.Embedded.1',
      systemPath: host,
      gpuLayout: GpuLayout.NVIDIA_HGX,
      gpuChassisIds: ['HGX_GPU_0', 'HGX_GPU_1'],
      nvswitchChassisIds: ['HGX_NVSwitch_0', 'HGX_NVSwitch_1'],
      gpuProcessorPaths: [`${baseboard}/Processors/GPU_0`, `${baseboard}/Processors/GPU_1`],
      cpuProcessorPaths: [`${host}/Processors/CPU.Socket.0`, `${host}/Processors/CPU.Socket.1`],
      drivePaths: [`${host}/Storage/AHCI.SL.6-1/Drives/Disk.0`],
      nicPaths: [`${host}/EthernetInterfaces/NIC.Embedded.1-1-1`],
    });
  });
});
