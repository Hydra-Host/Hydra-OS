import { describe, expect, it, vi } from 'vitest';

import { findZoneSupplierRecipients, type FindZoneSupplierMembers } from '../zone-supplier-recipients';

describe('findZoneSupplierRecipients', () => {
  it('returns members of distinct supplier orgs for the zone', async () => {
    const findDevices = vi.fn().mockResolvedValue([{ supplierId: 'sup-a' }, { supplierId: 'sup-b' }]);
    const findMembers = vi.fn().mockResolvedValue([
      { organizationId: 'sup-a', user: { id: 'u-1' } },
      { organizationId: 'sup-b', user: { id: 'u-2' } },
      { organizationId: 'sup-b', user: { id: 'u-1' } },
    ]);

    await expect(findZoneSupplierRecipients('zone-1', findDevices, findMembers)).resolves.toEqual([
      { organizationId: 'sup-a', userIds: ['u-1'] },
      { organizationId: 'sup-b', userIds: ['u-2', 'u-1'] },
    ]);

    expect(findDevices).toHaveBeenCalledWith({
      where: { zoneId: 'zone-1', deletedAt: null, supplierId: { not: null } },
      select: { supplierId: true },
      distinct: ['supplierId'],
    });
    expect(findMembers).toHaveBeenCalledWith({
      where: { organizationId: { in: ['sup-a', 'sup-b'] }, deletedAt: null, user: { kind: 'Human' } },
      select: { organizationId: true, user: { select: { id: true } } },
    });
  });

  it('leaves service users out of the recipients', async () => {
    const findDevices = vi.fn().mockResolvedValue([{ supplierId: 'sup-a' }]);
    const members = [
      { organizationId: 'sup-a', user: { id: 'u-human', kind: 'Human' } },
      { organizationId: 'sup-a', user: { id: 'u-service', kind: 'Service' } },
    ];
    const findMembers: FindZoneSupplierMembers = ({ where }) =>
      Promise.resolve(
        members
          .filter((m) => where.organizationId.in.includes(m.organizationId) && m.user.kind === where.user.kind)
          .map((m) => ({ organizationId: m.organizationId, user: { id: m.user.id } })),
      );

    await expect(findZoneSupplierRecipients('zone-1', findDevices, findMembers)).resolves.toEqual([
      { organizationId: 'sup-a', userIds: ['u-human'] },
    ]);
  });

  it('sets organizationId when there is a single supplier org', async () => {
    const findDevices = vi.fn().mockResolvedValue([{ supplierId: 'sup-a' }]);
    const findMembers = vi.fn().mockResolvedValue([{ organizationId: 'sup-a', user: { id: 'u-1' } }]);

    await expect(findZoneSupplierRecipients('zone-1', findDevices, findMembers)).resolves.toEqual([
      { organizationId: 'sup-a', userIds: ['u-1'] },
    ]);
  });

  it('returns no recipients when the zone has no supplier devices', async () => {
    const findDevices = vi.fn().mockResolvedValue([]);
    const findMembers = vi.fn();

    await expect(findZoneSupplierRecipients('zone-1', findDevices, findMembers)).resolves.toEqual([]);
    expect(findMembers).not.toHaveBeenCalled();
  });
});
