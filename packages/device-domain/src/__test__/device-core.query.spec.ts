import { CableTerminationType, DeviceRole, DeviceStatus, type PrismaClient, RackFace } from '@repo/database';
import { paginateQuery } from '@repo/database/pagination';
import { describe, expect, it, vi } from 'vitest';
import { DEVICE_PORT_TABLES } from '../port-tables';
import {
  type DeviceCoreRow,
  deviceCableCounts,
  deviceCountsByRole,
  deviceCoreInclude,
  deviceListPaginationConfig,
  deviceListWhere,
  deviceLocalPorts,
  narrowsByDeviceFilters,
  presentDeviceCore,
} from '../device-core.query';

const row: DeviceCoreRow = {
  status: DeviceStatus.ACTIVE,
  systemSerial: null,
  chassisSerial: 'CH-1',
  serial: 'LEGACY-1',
  assetTag: 'AT-7',
  description: 'Feeds row 3',
  zone: { id: 'zone-1', name: 'Andromeda', uuidSuffix: 'abcde', region: { id: 'region-1', name: 'US East' } },
  supplier: { id: 'org-1', name: 'Hydra' },
  deviceModel: { id: 'model-1', manufacturer: { id: 'mfr-1', name: 'Vertiv' }, model: 'VP4N6037', heightU: 0 },
  rackAssignment: { position: null, face: RackFace.FRONT, heightU: 0, rack: { id: 'rack-1', name: 'R15' } },
  primaryIp4: null,
  primaryIp6: null,
  oobIp: { id: 'ip-1', address: '10.0.0.5/24', deletedAt: null, vrf: null },
  _count: {
    interfaces: 2,
    consolePorts: 0,
    consoleServerPorts: 0,
    powerPorts: 1,
    powerOutlets: 24,
    frontPorts: 0,
    rearPorts: 0,
  },
};

describe('presentDeviceCore', () => {
  it('nests zone, region, rack, model and supplier, and merges the cable count into counts', () => {
    const tags = [{ id: 'tag-1', name: 'feed-a', slug: 'feed-a', color: null }];

    expect(presentDeviceCore(row, tags, 3)).toEqual({
      status: DeviceStatus.ACTIVE,
      serial: 'LEGACY-1',
      systemSerial: null,
      chassisSerial: 'CH-1',
      assetTag: 'AT-7',
      description: 'Feeds row 3',
      zone: { id: 'zone-1', name: 'Andromeda', uuidSuffix: 'abcde', region: { id: 'region-1', name: 'US East' } },
      rackAssignment: { rack: { id: 'rack-1', name: 'R15' }, position: null, face: RackFace.FRONT, heightU: 0 },
      deviceModel: { id: 'model-1', manufacturer: { id: 'mfr-1', name: 'Vertiv' }, model: 'VP4N6037', heightU: 0 },
      supplier: { id: 'org-1', name: 'Hydra' },
      primaryIp4: null,
      primaryIp6: null,
      oobIp: { id: 'ip-1', address: '10.0.0.5/24', vrf: null, zone: null },
      tags,
      counts: {
        interfaces: 2,
        consolePorts: 0,
        consoleServerPorts: 0,
        powerPorts: 1,
        powerOutlets: 24,
        frontPorts: 0,
        rearPorts: 0,
        cables: 3,
      },
    });
  });

  it('keeps a null zone suffix null, so a zone that never had one is not rendered as a blank suffix', () => {
    const zone = { id: 'zone-1', name: 'Andromeda', uuidSuffix: null, region: null };

    expect(presentDeviceCore({ ...row, zone }, [], 0).zone?.uuidSuffix).toBeNull();
  });

  it('prefers the system serial over the legacy column', () => {
    expect(presentDeviceCore({ ...row, systemSerial: 'SYS-1' }, [], 0).serial).toBe('SYS-1');
  });

  it('returns null summaries for an unplaced device', () => {
    const core = presentDeviceCore(
      { ...row, zone: null, supplier: null, deviceModel: null, rackAssignment: null },
      [],
      0,
    );

    expect(core).toMatchObject({ zone: null, supplier: null, deviceModel: null, rackAssignment: null });
  });
});

describe('deviceListWhere', () => {
  it('is empty without filters', () => {
    expect(deviceListWhere({})).toEqual({});
  });

  it('maps the FK, status and manufacturer filters', () => {
    expect(
      deviceListWhere({
        zoneId: 'zone-1',
        deviceModelId: 'model-1',
        manufacturer: 'vertiv',
        status: DeviceStatus.PLANNED,
      }),
    ).toEqual({
      zoneId: 'zone-1',
      deviceModelId: 'model-1',
      status: DeviceStatus.PLANNED,
      deviceModel: { manufacturer: { name: { equals: 'vertiv', mode: 'insensitive' } } },
    });
  });

  it('keeps only devices without a rack when unracked is true', () => {
    expect(deviceListWhere({ zoneId: 'zone-1', unracked: true })).toEqual({
      zoneId: 'zone-1',
      NOT: { rackAssignment: { is: { deletedAt: null } } },
    });
  });

  it('keeps only racked devices when unracked is false', () => {
    expect(deviceListWhere({ unracked: false })).toEqual({ rackAssignment: { is: { deletedAt: null } } });
  });

  it('filters by rack', () => {
    expect(deviceListWhere({ rackId: 'rack-1' })).toEqual({
      rackAssignment: { is: { rackId: 'rack-1', deletedAt: null } },
    });
  });
});

describe('deviceCountsByRole', () => {
  it('counts live devices per role in role order, role-less last', async () => {
    const groupBy = vi.fn().mockResolvedValue([
      { role: null, _count: { _all: 1 } },
      { role: DeviceRole.PDU, _count: { _all: 4 } },
      { role: DeviceRole.Switch, _count: { _all: 2 } },
    ]);

    const counts = await deviceCountsByRole({ device: { groupBy } } as unknown as Pick<PrismaClient, 'device'>, {
      deviceModelId: 'model-1',
    });

    expect(groupBy).toHaveBeenCalledWith({
      by: ['role'],
      where: { deviceModelId: 'model-1', deletedAt: null },
      _count: { _all: true },
    });
    expect(counts).toEqual([
      { role: DeviceRole.Switch, count: 2 },
      { role: DeviceRole.PDU, count: 4 },
      { role: null, count: 1 },
    ]);
  });
});

describe('deviceCableCounts', () => {
  it('skips the query when no devices are given', async () => {
    const $queryRaw = vi.fn();

    const counts = await deviceCableCounts({ $queryRaw } as unknown as Pick<PrismaClient, '$queryRaw'>, []);

    expect(counts.size).toBe(0);
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it('maps the bigint counts per device', async () => {
    const $queryRaw = vi.fn().mockResolvedValue([{ deviceId: 'device-1', cables: 5n }]);

    const counts = await deviceCableCounts({ $queryRaw } as unknown as Pick<PrismaClient, '$queryRaw'>, [
      'device-1',
      'device-2',
    ]);

    expect(counts.get('device-1')).toBe(5);
    expect(counts.has('device-2')).toBe(false);
  });
});

describe('narrowsByDeviceFilters', () => {
  it.each([
    [{}, false],
    [{ zoneId: 'z' }, true],
    [{ unracked: false }, true],
    [{ filters: 'zone:eq:Andromeda' }, true],
    [{ filters: 'gpuModel:eq:H100' }, false],
  ])('%j → %s', (query, narrows) => {
    expect(narrowsByDeviceFilters(query)).toBe(narrows);
  });

  it('only counts the pills it is given', () => {
    expect(narrowsByDeviceFilters({ filters: 'zoneName:eq:A' }, ['zoneName'])).toBe(true);
    expect(narrowsByDeviceFilters({ filters: 'status:eq:ACTIVE' }, ['zoneName'])).toBe(false);
  });
});

describe('deviceListPaginationConfig status pill', () => {
  const paginate = async (filters: string) => {
    const findMany = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    await paginateQuery({ findMany, count }, { page: 1, pageSize: 25, filters }, deviceListPaginationConfig);
    return findMany.mock.calls[0][0].where;
  };

  it.each(['status:eq:REVOKED', 'status:neq:REVOKED'])(
    'drops %s rather than handing Prisma a value DeviceStatus does not have',
    async (filters) => {
      expect(await paginate(filters)).toEqual({});
    },
  );

  it.each(Object.values(DeviceStatus))('still narrows by %s', async (status) => {
    expect(await paginate(`status:eq:${status}`)).toEqual({ AND: [{ status }] });
  });
});

describe('deviceLocalPorts', () => {
  const ports = (prefix: string) => [{ id: `${prefix}-1`, name: `${prefix}0` }];
  const device = {
    interfaces: ports('if'),
    consolePorts: ports('cp'),
    consoleServerPorts: ports('csp'),
    powerPorts: ports('pp'),
    powerOutlets: ports('po'),
    frontPorts: ports('fp'),
    rearPorts: ports('rp'),
  };

  it('lists the ports of every relation with their termination type, in relation order', () => {
    expect(deviceLocalPorts(device)).toEqual([
      { terminationType: CableTerminationType.INTERFACE, terminationId: 'if-1', name: 'if0' },
      { terminationType: CableTerminationType.CONSOLE_PORT, terminationId: 'cp-1', name: 'cp0' },
      { terminationType: CableTerminationType.CONSOLE_SERVER_PORT, terminationId: 'csp-1', name: 'csp0' },
      { terminationType: CableTerminationType.POWER_PORT, terminationId: 'pp-1', name: 'pp0' },
      { terminationType: CableTerminationType.POWER_OUTLET, terminationId: 'po-1', name: 'po0' },
      { terminationType: CableTerminationType.FRONT_PORT, terminationId: 'fp-1', name: 'fp0' },
      { terminationType: CableTerminationType.REAR_PORT, terminationId: 'rp-1', name: 'rp0' },
    ]);
  });

  it('is empty for a device without ports', () => {
    expect(
      deviceLocalPorts({
        interfaces: [],
        consolePorts: [],
        consoleServerPorts: [],
        powerPorts: [],
        powerOutlets: [],
        frontPorts: [],
        rearPorts: [],
      }),
    ).toEqual([]);
  });

  it('covers every device port type the cable queries know and every relation the core read counts', () => {
    const empty = {
      interfaces: [{ id: 'a', name: 'a' }],
      consolePorts: [{ id: 'b', name: 'b' }],
      consoleServerPorts: [{ id: 'c', name: 'c' }],
      powerPorts: [{ id: 'd', name: 'd' }],
      powerOutlets: [{ id: 'e', name: 'e' }],
      frontPorts: [{ id: 'f', name: 'f' }],
      rearPorts: [{ id: 'g', name: 'g' }],
    };

    expect(deviceLocalPorts(empty).map((port) => port.terminationType).sort()).toEqual(
      Object.keys(DEVICE_PORT_TABLES).sort(),
    );
    expect(Object.keys(empty).sort()).toEqual(Object.keys(deviceCoreInclude._count.select).sort());
  });
});
