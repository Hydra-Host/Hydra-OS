import type { PrismaClient } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';
import { ipAddressListFrom, natInsideError, toIpAddressRead, type IpAddressReadRow } from '../ip-address-read.query';

const ROW: IpAddressReadRow = {
  id: 'ip-1',
  address: '10.100.0.10/16',
  status: 'ACTIVE',
  dnsName: null,
  organizationId: 'org-1',
  vrfId: 'vrf-1',
  interfaceId: 'if-1',
  natInsideId: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletedAt: null,
  vrfName: 'phx-1',
  vrfDeletedAt: null,
  organizationName: 'Hydra',
  interfaceName: 'eth0',
  deviceId: 'dev-1',
  deviceName: 'gpu-01',
  deviceRole: 'Server',
  zoneId: null,
  zoneName: null,
  rackId: null,
  rackName: null,
  natInsideAddress: null,
  parentPrefix: null,
  natOutside: [],
};

function client(inside: unknown) {
  const findUnique = vi.fn().mockResolvedValue(inside);
  return { findUnique, client: { ipAddress: { findUnique } } as unknown as Pick<PrismaClient, 'ipAddress'> };
}

describe('toIpAddressRead', () => {
  it('nests the interface device and drops the flat join columns', () => {
    const read = toIpAddressRead(ROW);

    expect(read.interface).toEqual({
      id: 'if-1',
      name: 'eth0',
      device: { id: 'dev-1', name: 'gpu-01', role: 'Server', zone: null, rack: null },
    });
    expect(read.vrf).toEqual({ id: 'vrf-1', name: 'phx-1' });
    expect(read).not.toHaveProperty('deviceName');
    expect(read).not.toHaveProperty('vrfDeletedAt');
  });

  it('leaves the interface null when its device is gone', () => {
    expect(toIpAddressRead({ ...ROW, deviceId: null }).interface).toBeNull();
  });
});

describe('ipAddressListFrom', () => {
  it('adds the parent prefix join only for its filter pill', () => {
    expect(ipAddressListFrom(undefined).sql).not.toContain('"Prefix" pp');
    expect(ipAddressListFrom('prefix:eq:10.0.0.0/8').sql).toContain('"Prefix" pp');
  });
});

describe('ipAddressListFrom rack joins', () => {
  it('reads the rack through the live assignment only', () => {
    const { sql } = ipAddressListFrom(undefined);
    expect(sql).toContain('"DeviceRackAssignment" dra ON dra."deviceId" = d.id AND dra."deletedAt" IS NULL');
    expect(sql).toContain('"Rack" r ON r.id = dra."rackId" AND r."deletedAt" IS NULL');
  });
});

describe('natInsideError', () => {
  it('rejects the address as its own nat inside address without a lookup', async () => {
    const { client: db, findUnique } = client(null);

    expect(await natInsideError(db, 'ip-1', 'ip-1', 'org-1')).toMatch(/own NAT inside/);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('accepts a live address of the same organization', async () => {
    const { client: db, findUnique } = client({ id: 'ip-2' });

    expect(await natInsideError(db, 'ip-1', 'ip-2', 'org-1')).toBeNull();
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: 'ip-2', organizationId: 'org-1', deletedAt: null },
      select: { id: true },
    });
  });
});
