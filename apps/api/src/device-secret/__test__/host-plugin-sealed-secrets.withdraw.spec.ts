// Proves the plugin seam for a deleted zone's atoms validates its input, and that only a soft-deleted zone is touched.
// Setup: the binding over a stubbed access service, and the access service over a stubbed Prisma and publisher.
import type { PluginWithdrawDeletedZoneAtomsRequest } from '@hydrahost/plugin-sdk';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { MAX_WITHDRAWN_ZONE_ATOMS, type WithdrawDeletedZoneAtomsBody } from '@repo/api-client';
import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { DeviceSecretAccessService } from '../device-secret-access.service';
import { HostPluginSealedSecrets } from '../host-plugin-sealed-secrets';

const ZONE_ID = '00000000-0000-4000-8000-111111111111';
const DEVICE_ID = '00000000-0000-4000-8000-222222222222';
const ATOMS = {
  deviceSecrets: [{ deviceId: DEVICE_ID, purpose: 'BMC' as const, kind: 'USER' as const }],
  zoneSecretPurposes: ['SNMP_DEFAULT' as const],
  serverTokenDeviceIds: [DEVICE_ID],
};

describe('HostPluginSealedSecrets.withdrawDeletedZoneAtoms', () => {
  const access = { withdrawDeletedZoneAtomsFor: vi.fn() };
  const binding = new HostPluginSealedSecrets(access as never, {} as never);

  beforeEach(() => {
    vi.clearAllMocks();
    access.withdrawDeletedZoneAtomsFor.mockResolvedValue({ withdrawn: 3 });
  });

  it('forwards a valid request and returns the count', async () => {
    await expect(binding.withdrawDeletedZoneAtoms({ zoneId: ZONE_ID, ...ATOMS })).resolves.toEqual({ withdrawn: 3 });
    expect(access.withdrawDeletedZoneAtomsFor).toHaveBeenCalledWith(ZONE_ID, ATOMS);
  });

  it.each([
    ['a zone id that is not a uuid', { zoneId: 'zone-1', ...ATOMS }],
    ['an unknown purpose', { zoneId: ZONE_ID, ...ATOMS, deviceSecrets: [{ deviceId: DEVICE_ID, purpose: 'X', kind: 'USER' }] }],
    ['an unknown zone purpose', { zoneId: ZONE_ID, ...ATOMS, zoneSecretPurposes: ['OTHER'] }],
    ['a device id that is not a uuid', { zoneId: ZONE_ID, ...ATOMS, serverTokenDeviceIds: ['d-1'] }],
    [
      'more server tokens than the shared bound',
      { zoneId: ZONE_ID, ...ATOMS, serverTokenDeviceIds: Array.from({ length: MAX_WITHDRAWN_ZONE_ATOMS + 1 }, () => DEVICE_ID) },
    ],
  ])('refuses %s with 400 and calls nothing', async (_label, input) => {
    await expect(binding.withdrawDeletedZoneAtoms(input)).rejects.toBeInstanceOf(BadRequestException);
    expect(access.withdrawDeletedZoneAtomsFor).not.toHaveBeenCalled();
  });

  it('takes the fields of the shared withdraw body and the zone id, as the SDK request type names them', () => {
    expectTypeOf<keyof PluginWithdrawDeletedZoneAtomsRequest>().toEqualTypeOf<keyof WithdrawDeletedZoneAtomsBody | 'zoneId'>();
  });
});

describe('DeviceSecretAccessService.withdrawDeletedZoneAtomsFor', () => {
  const findUnique = vi.fn();
  const withdrawDeletedZone = vi.fn();
  const service: DeviceSecretAccessService = Object.assign(Object.create(DeviceSecretAccessService.prototype) as object, {
    prisma: { zone: { findUnique } },
    atomPublisher: { withdrawDeletedZone },
  }) as unknown as DeviceSecretAccessService;

  beforeEach(() => {
    vi.clearAllMocks();
    withdrawDeletedZone.mockResolvedValue(3);
  });

  it('withdraws the atoms of a soft-deleted zone', async () => {
    findUnique.mockResolvedValue({ deletedAt: new Date() });

    await expect(service.withdrawDeletedZoneAtomsFor(ZONE_ID, ATOMS)).resolves.toEqual({ withdrawn: 3 });
    expect(withdrawDeletedZone).toHaveBeenCalledWith(ZONE_ID, ATOMS);
  });

  it.each([
    ['a live zone', { deletedAt: null }],
    ['an unknown zone', null],
  ])('answers 404 for %s and deletes nothing', async (_label, zone) => {
    findUnique.mockResolvedValue(zone);

    await expect(service.withdrawDeletedZoneAtomsFor(ZONE_ID, ATOMS)).rejects.toBeInstanceOf(NotFoundException);
    expect(withdrawDeletedZone).not.toHaveBeenCalled();
  });
});
