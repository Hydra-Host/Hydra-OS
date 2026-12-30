import {
  IDENTITY_VECTORS,
  MANAGER,
  mutateTree,
  SERVICE_ROOT,
  SYSTEM,
  SYSTEMS,
  vectorOf,
  type RedfishTree,
} from '@repo/redfish-identity/testing';
import { isRecord } from '@repo/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { logWarning } from '../../../logger';
import type { VendorHints } from '../device-vendor-hints';
import {
  GpuLayout,
  identifyVendor,
  layoutRuleFor,
  RecordedProbeClient,
  RedfishDeviceVendorHints,
} from '../redfish-device-vendor-hints';

vi.mock('../../../logger', () => ({ logInfo: vi.fn(), logWarning: vi.fn() }));

const CHASSIS_LIST = '/redfish/v1/Chassis';
const PCIE_DEVICES = '/redfish/v1/Chassis/1/PCIeDevices';
const GRAPHICS_CONTROLLERS = '/redfish/v1/Systems/1/GraphicsControllers';

const SUPERMICRO_WITHOUT_VENDOR = vectorOf('supermicro/aspeed/sys-821ge-tnhr').tree;
const ILO4 = vectorOf('hp/ilo4/dl360').tree;
const DELL = vectorOf('dell/idrac9/r760xa').tree;

const GPU_SLOTS: RedfishTree = {
  [PCIE_DEVICES]: { Members: ['NIC1', 'GPU1', 'GPU2'].map((id) => ({ '@odata.id': `${PCIE_DEVICES}/${id}` })) },
  [`${PCIE_DEVICES}/GPU1`]: { Oem: { Supermicro: { GPUSlot: 1 } } },
  [`${PCIE_DEVICES}/GPU2`]: { Oem: { Supermicro: { GPUSlot: 2 } } },
};

function chassisList(...ids: string[]): RedfishTree {
  return { [CHASSIS_LIST]: { Members: ids.map((id) => ({ '@odata.id': `${CHASSIS_LIST}/${id}` })) } };
}

async function discover(...parts: RedfishTree[]): Promise<{ hints: VendorHints; calls: readonly string[] }> {
  const recordings: Record<string, Record<string, unknown>> = {};
  for (const [path, body] of parts.flatMap((part) => Object.entries(part))) {
    if (isRecord(body)) recordings[path] = body;
  }
  const probe = new RecordedProbeClient(recordings);
  return { hints: await new RedfishDeviceVendorHints(probe).get('d1'), calls: probe.calls };
}

beforeEach(() => {
  vi.mocked(logWarning).mockClear();
});

describe('GPU layout by BMC stack', () => {
  it('reads the GPU slots of a Supermicro board whose ServiceRoot names no Vendor', async () => {
    const { hints, calls } = await discover(SUPERMICRO_WITHOUT_VENDOR, chassisList('1'), GPU_SLOTS);

    expect(hints.vendor).toBe('');
    expect(hints.gpuLayout).toBe(GpuLayout.SUPERMICRO_ASPEED);
    expect(hints.gpuSlots).toEqual([1, 2]);
    expect(calls.slice(0, 6)).toEqual([SERVICE_ROOT, CHASSIS_LIST, SYSTEMS, SYSTEM, MANAGER, PCIE_DEVICES]);
    expect(calls).not.toContain(GRAPHICS_CONTROLLERS);
    expect(logWarning).not.toHaveBeenCalled();
  });

  it('tries GraphicsControllers when a board without a Vendor has no GPU slots', async () => {
    const { hints } = await discover(SUPERMICRO_WITHOUT_VENDOR, chassisList('1'), {
      [GRAPHICS_CONTROLLERS]: { 'Members@odata.count': 4 },
    });

    expect(hints.gpuLayout).toBe(GpuLayout.GRAPHICS_CONTROLLER);
    expect(hints.gpuCount).toBe(4);
  });

  it('sets the trailing-slash baseline on an iLO 4', async () => {
    const { hints } = await discover(ILO4, chassisList('1'));

    expect(hints.baselineUrlTrailingSlash).toBe(true);
    expect(hints.gpuLayout).toBe(GpuLayout.NONE);
  });

  it.each([
    { chassis: 'HGX_GPU_0', gpuLayout: GpuLayout.NVIDIA_HGX },
    { chassis: 'GPU_1', gpuLayout: GpuLayout.CISCO_CBMC },
  ])('takes $gpuLayout from the $chassis chassis without an identity read', async ({ chassis, gpuLayout }) => {
    const { hints, calls } = await discover(SUPERMICRO_WITHOUT_VENDOR, chassisList('1', chassis), GPU_SLOTS);

    expect(hints.gpuLayout).toBe(gpuLayout);
    expect(calls).not.toContain(MANAGER);
  });
});

describe('GPU layout of a board without a BMC stack', () => {
  const DELL_GPU_SENSORS: RedfishTree = {
    '/redfish/v1/Systems/System.Embedded.1/Oem/Dell/DellGPUSensors': { 'Members@odata.count': 2 },
  };

  it.each([
    { name: 'the Manager read fails', edit: { path: MANAGER, remove: true }, code: 'identityUnreadable' },
    {
      name: 'no rule knows the controller generation',
      edit: { path: MANAGER, patch: { Model: '17G Monolithic' } },
      code: 'controllerGenerationUnknown',
    },
  ] as const)('keeps the layout of the ServiceRoot vendor when $name', async ({ edit, code }) => {
    const { hints } = await discover(mutateTree(DELL, [edit]), chassisList('1'), DELL_GPU_SENSORS);

    expect(hints.gpuLayout).toBe(GpuLayout.DELL_IDRAC9);
    expect(hints.gpuCount).toBe(2);
    expect(logWarning).toHaveBeenCalledWith(expect.stringContaining(code), expect.anything());
  });

  it.for(
    IDENTITY_VECTORS.map(({ name, tree, expected }) => {
      const root = tree[SERVICE_ROOT];
      return { name, stack: expected.stack, vendor: isRecord(root) ? identifyVendor(root).vendor : '' };
    }).filter(({ vendor }) => vendor !== ''),
  )('$name gets the same rule from its vendor $vendor as from its stack', ({ stack, vendor }) => {
    expect(layoutRuleFor('unknown', vendor)).toEqual(layoutRuleFor(stack, vendor));
  });

  it('has no rule for a vendor that it does not know', () => {
    expect(layoutRuleFor('unknown', 'acme')).toEqual({ probe: 'none', trailingSlash: false });
  });
});
