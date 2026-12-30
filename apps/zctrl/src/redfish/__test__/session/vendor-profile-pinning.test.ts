import { afterEach, describe, expect, it, vi } from 'vitest';

import { pinnedRoutingStack, pinRoutingStack } from '../../vendor/base/device-pin.js';
import { BMC_STACKS, type BmcStackTable } from '../../stacks/index.js';
import { RedfishDevice } from '../../vendor/base/base.js';
import { RedfishBootHandler } from '../../vendor/base/boot.js';
import { RedfishPowerHandler } from '../../vendor/base/power.js';
import { vendorProfileFor, vendorProfileOf } from '../../vendor/base/registry.js';
import { RedfishTeeHandler } from '../../vendor/base/tee.js';
import { BaseVendorProfile } from '../../vendor/base/vendor-profile.js';
import { DellVendorProfile } from '../../vendor/dell/index.js';
import { SupermicroVendorProfile } from '../../vendor/supermicro/index.js';

class PinnedProfile extends BaseVendorProfile {
  readonly tagPattern = /^pinned\./;
}

function stacksRouting(profile: BaseVendorProfile): BmcStackTable {
  return { ...BMC_STACKS, idrac9: { ...BMC_STACKS.idrac9, profile: () => profile } };
}

function dellDevice(): RedfishDevice {
  const device = new RedfishDevice('pin-job', 'pin-device', '127.0.0.1', 'u', 'p');
  device.vendor = 'dell';
  device.controller = 'idrac9';
  device.model = 'r760xa';
  return device;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('vendorProfileFor', () => {
  it('routes an unpinned device by its tag on every call', () => {
    const device = dellDevice();

    expect(vendorProfileFor(device)).toBe(vendorProfileOf(DellVendorProfile));
    device.vendor = 'supermicro';
    expect(vendorProfileFor(device)).toBe(vendorProfileOf(SupermicroVendorProfile));
    expect(pinnedRoutingStack(device)).toBeNull();
  });

  it('serves the profile of the pinned routing stack after the tag changes', () => {
    const device = dellDevice();
    const pinned = new PinnedProfile();

    pinRoutingStack(device, stacksRouting(pinned), 'idrac9');
    device.vendor = 'supermicro';

    expect(vendorProfileFor(device)).toBe(pinned);
    expect(pinnedRoutingStack(device)).toBe('idrac9');
  });

  it('routes the power, boot and TEE seams through the pinned stack profile', async () => {
    const device = dellDevice();
    const pinned = new PinnedProfile();
    const reboot = vi.spyOn(pinned, 'reboot').mockResolvedValue(undefined);
    const setIpmi = vi.spyOn(pinned, 'setIpmi').mockResolvedValue(undefined);
    const setTee = vi.spyOn(pinned, 'setTee').mockResolvedValue(true);
    pinRoutingStack(device, stacksRouting(pinned), 'idrac9');

    await new RedfishPowerHandler(device, 'pin-job').reboot();
    await new RedfishBootHandler(device, 'pin-job').setIpmi(true);
    const teeSet = await new RedfishTeeHandler(device, 'pin-job').setTee(true);

    expect(reboot).toHaveBeenCalledTimes(1);
    expect(setIpmi).toHaveBeenCalledWith(expect.any(RedfishBootHandler), true);
    expect(setTee).toHaveBeenCalledWith(expect.any(RedfishTeeHandler), true);
    expect(teeSet).toBe(true);
  });

  it('leaves another device on tag routing', () => {
    pinRoutingStack(dellDevice(), stacksRouting(new PinnedProfile()), 'idrac9');

    expect(vendorProfileFor(dellDevice())).toBe(vendorProfileOf(DellVendorProfile));
  });
});
