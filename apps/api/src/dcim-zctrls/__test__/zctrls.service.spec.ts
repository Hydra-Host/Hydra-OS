import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ActiveRecordRegistry } from '@repo/active-record';
import { TagAssignmentRepository } from '@repo/tags';
import { ContextService } from 'src/common/context/context.service';
import { REDIS_CLIENT } from 'src/common/redis';
import { DeviceCoreUpdateEffects } from 'src/device-telemetry/device-core-update-effects.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ZctrlRecord } from '../zctrl.record';
import { ZctrlsService } from '../zctrls.service';

async function makeGatedService(onPermission?: () => void) {
  ActiveRecordRegistry.configureForTest({ $queryRaw: vi.fn().mockResolvedValue([]) }, null);
  const context = {
    requireIdentity: { organization: { id: 'org-1' } },
    requirePermission: vi.fn(onPermission),
  };
  const prisma = {
    device: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
      count: vi.fn().mockResolvedValue(0),
    },
    $queryRaw: vi.fn().mockResolvedValue([]),
  };
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      ZctrlsService,
      { provide: ContextService, useValue: context },
      { provide: PrismaClient, useValue: prisma },
      { provide: REDIS_CLIENT, useValue: { hgetall: vi.fn().mockResolvedValue({}) } },
      { provide: TagAssignmentRepository, useValue: { tagsByObject: vi.fn() } },
      { provide: DeviceCoreUpdateEffects, useValue: { applied: vi.fn() } },
      { provide: 'LoggerServiceZctrlsService', useValue: { warn: vi.fn(), error: vi.fn(), log: vi.fn() } },
    ],
  }).compile();
  return { service: module.get<ZctrlsService>(ZctrlsService), context, prisma };
}

describe('ZctrlsService — dcim:read gate (DEFECT bsec-ljp.19.1)', () => {
  it('requires dcim:read before listing zctrls, and refuses without it', async () => {
    const { service, context, prisma } = await makeGatedService();
    await service.getZctrlsPaginated({ page: 1, limit: 10 } as never);
    expect(context.requirePermission).toHaveBeenCalledWith('dcim', 'read');

    const denied = await makeGatedService(() => {
      throw new Error('You do not have permission to perform this action (requires dcim:read)');
    });
    await expect(denied.service.getZctrlsPaginated({ page: 1, limit: 10 } as never)).rejects.toThrow(/dcim:read/);
    expect(denied.prisma.device.findMany).not.toHaveBeenCalled();
    void prisma;
  });

  it('requires dcim:read before returning a single zctrl', async () => {
    const denied = await makeGatedService(() => {
      throw new Error('You do not have permission to perform this action (requires dcim:read)');
    });
    await expect(denied.service.getZctrlById('zctrl-1')).rejects.toThrow(/dcim:read/);
    expect(denied.prisma.device.findUnique).not.toHaveBeenCalled();
  });

  it('requires dcim:read before writing a zone controller update', async () => {
    const update = vi.spyOn(ZctrlRecord, 'updateByDeviceId');
    const denied = await makeGatedService(() => {
      throw new Error('You do not have permission to perform this action (requires dcim:read)');
    });
    await expect(denied.service.updateZctrl('zctrl-1', { nickname: 'edge-02' })).rejects.toThrow(/dcim:read/);
    expect(update).not.toHaveBeenCalled();
    update.mockRestore();
  });
});

describe('ZctrlsService', () => {
  let service: ZctrlsService;

  let mockContextService: {
    requireIdentity: { organization: { id: string } };
    requirePermission: ReturnType<typeof vi.fn>;
  };

  let mockPrismaClient: {
    device: {
      findMany: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
      count: ReturnType<typeof vi.fn>;
    };
    $queryRaw: ReturnType<typeof vi.fn>;
  };

  let mockRedis: { hgetall: ReturnType<typeof vi.fn> };

  const mockTagAssignments = { tagsByObject: vi.fn() };
  const effects = { applied: vi.fn() };
  const registryQueryRaw = vi.fn();

  let mockLogger: { warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn>; log: ReturnType<typeof vi.fn> };

  const mockZctrlDevice = (overrides: Record<string, any> = {}) => ({
    id: 'device-uuid-1',
    name: 'Zctrl-01',
    nickname: null,
    status: 'ACTIVE',
    zoneId: 'zone-uuid-a',
    zone: { id: 'zone-uuid-a', name: 'Zone A', region: { id: 'region-1', name: 'EU' } },
    systemSerial: 'SYS-1',
    chassisSerial: null,
    serial: null,
    assetTag: null,
    description: null,
    supplier: { id: 'org-1', name: 'Supplier' },
    deviceModel: null,
    rackAssignment: { position: 40, face: 'FRONT', heightU: 1, rack: { id: 'rack-1', name: 'R01' } },
    primaryIp4: null,
    primaryIp6: null,
    oobIp: null,
    _count: {
      interfaces: 1,
      consolePorts: 0,
      consoleServerPorts: 0,
      powerPorts: 2,
      powerOutlets: 0,
      frontPorts: 0,
      rearPorts: 0,
    },
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    interfaces: [
      {
        name: 'eth0',
        type: null,
        macAddress: 'AA:BB:CC:DD:EE:FF',
        mgmtOnly: false,
        enabled: true,
        markConnected: true,
        ipAddresses: [{ id: 'ip-uuid-1', address: '10.0.0.1/24' }],
      },
    ],
    ...overrides,
  });

  beforeEach(async () => {
    mockContextService = {
      requireIdentity: { organization: { id: 'org-1' } },
      requirePermission: vi.fn(),
    };

    mockPrismaClient = {
      device: {
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue(null),
        count: vi.fn().mockResolvedValue(0),
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
    };

    mockRedis = { hgetall: vi.fn().mockResolvedValue({}) };
    mockTagAssignments.tagsByObject.mockReset().mockResolvedValue(new Map());
    registryQueryRaw.mockReset().mockResolvedValue([]);
    ActiveRecordRegistry.configureForTest({ $queryRaw: registryQueryRaw }, null);

    mockLogger = { warn: vi.fn(), error: vi.fn(), log: vi.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ZctrlsService,
        { provide: ContextService, useValue: mockContextService },
        { provide: PrismaClient, useValue: mockPrismaClient },
        { provide: REDIS_CLIENT, useValue: mockRedis },
        { provide: TagAssignmentRepository, useValue: mockTagAssignments },
        { provide: DeviceCoreUpdateEffects, useValue: effects },
        { provide: 'LoggerServiceZctrlsService', useValue: mockLogger },
      ],
    }).compile();

    service = module.get<ZctrlsService>(ZctrlsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getZctrlsPaginated', () => {
    it('maps the page with the shared device core, scoped to the org', async () => {
      mockPrismaClient.device.findMany.mockResolvedValue([mockZctrlDevice()]);
      mockPrismaClient.device.count.mockResolvedValue(1);
      mockTagAssignments.tagsByObject.mockResolvedValue(
        new Map([['device-uuid-1', [{ id: 'tag-1', name: 'edge', slug: 'edge', color: null }]]]),
      );
      registryQueryRaw.mockResolvedValue([{ deviceId: 'device-uuid-1', cables: 2n }]);

      const result = await service.getZctrlsPaginated({ page: 1, pageSize: 20 });

      expect(result.meta).toEqual({ page: 1, pageSize: 20, totalItems: 1, totalPages: 1 });
      expect(result.data).toEqual([
        {
          id: 'device-uuid-1',
          name: 'Zctrl-01',
          nickname: null,
          status: 'active',
          type: 'managed',
          datacenter: { id: 'zone-uuid-a', name: 'Zone A' },
          zone: { id: 'zone-uuid-a', name: 'Zone A', region: { id: 'region-1', name: 'EU' } },
          interfaces: [
            {
              name: 'eth0',
              type: null,
              mac_address: 'AA:BB:CC:DD:EE:FF',
              ip_addresses: [{ id: 'ip-uuid-1', address: '10.0.0.1/24' }],
              mark_connected: true,
              enabled: true,
              mgmt_only: false,
            },
          ],
          serial: 'SYS-1',
          systemSerial: 'SYS-1',
          chassisSerial: null,
          assetTag: null,
          description: null,
          rackAssignment: { rack: { id: 'rack-1', name: 'R01' }, position: 40, face: 'FRONT', heightU: 1 },
          deviceModel: null,
          supplier: { id: 'org-1', name: 'Supplier' },
          primaryIp4: null,
          primaryIp6: null,
          oobIp: null,
          tags: [{ id: 'tag-1', name: 'edge', slug: 'edge', color: null }],
          counts: {
            interfaces: 1,
            consolePorts: 0,
            consoleServerPorts: 0,
            powerPorts: 2,
            powerOutlets: 0,
            frontPorts: 0,
            rearPorts: 0,
            cables: 2,
          },
          online: false,
          is_leader: false,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-02T00:00:00.000Z',
          active_plugins: [],
        },
      ]);
      expect(mockPrismaClient.device.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ role: 'Bridge', supplierId: 'org-1', deletedAt: null }),
          include: expect.objectContaining({ interfaces: expect.anything(), rackAssignment: expect.anything() }),
        }),
      );
    });

    it('applies the shared device filters', async () => {
      await service.getZctrlsPaginated({ page: 1, zoneId: 'zone-uuid-a', deviceModelId: 'model-1', unracked: true });

      expect(mockPrismaClient.device.findMany.mock.calls[0][0].where).toMatchObject({
        role: 'Bridge',
        supplierId: 'org-1',
        zoneId: 'zone-uuid-a',
        deviceModelId: 'model-1',
        NOT: { rackAssignment: { is: { deletedAt: null } } },
      });
    });

    it('resolves the shared filter pills against the database', async () => {
      await service.getZctrlsPaginated({ page: 1, filters: 'zone:eq:Zone A|unracked:eq:Yes' });

      expect(mockPrismaClient.device.findMany.mock.calls[0][0].where.AND).toEqual([
        { zone: { name: { equals: 'Zone A', mode: 'insensitive' } } },
        { NOT: { rackAssignment: { is: { deletedAt: null } } } },
      ]);
    });

    it('narrows by the documented zoneName and datacenterName filters', async () => {
      await service.getZctrlsPaginated({ page: 1, filters: 'zoneName:eq:zz-nosuch-zone' });
      await service.getZctrlsPaginated({ page: 1, filters: 'datacenterName:contains:arizona' });

      expect(mockPrismaClient.device.findMany.mock.calls[0][0].where.AND).toEqual([
        { zone: { name: { equals: 'zz-nosuch-zone', mode: 'insensitive' } } },
      ]);
      expect(mockPrismaClient.device.findMany.mock.calls[1][0].where.AND).toEqual([
        { zone: { name: { contains: 'arizona', mode: 'insensitive' } } },
      ]);
    });

    it('does not add a zone filter when zoneId is omitted', async () => {
      await service.getZctrlsPaginated({ page: 1, pageSize: 20 });

      expect(mockPrismaClient.device.findMany.mock.calls[0][0].where).not.toHaveProperty('zoneId');
    });
  });

  describe('getZctrlById', () => {
    it('returns the zctrl looked up by its device UUID', async () => {
      mockPrismaClient.device.findUnique.mockResolvedValue(mockZctrlDevice({ id: 'device-uuid-5', name: 'Zctrl-05' }));

      const result = await service.getZctrlById('device-uuid-5');

      expect(result.id).toBe('device-uuid-5');
      expect(result.name).toBe('Zctrl-05');
      expect(result.type).toBe('managed');
      expect(mockPrismaClient.device.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 'device-uuid-5', role: 'Bridge' }) }),
      );
    });

    it('throws NotFoundException when the zctrl is not found', async () => {
      mockPrismaClient.device.findUnique.mockResolvedValue(null);

      await expect(service.getZctrlById('missing-uuid')).rejects.toThrow(NotFoundException);
      await expect(service.getZctrlById('missing-uuid')).rejects.toThrow('Zone controller not found');
    });
  });

  describe('updateZctrl', () => {
    it('saves through the zone controller record, applies the change effects and returns the zone controller re-read', async () => {
      const change = { deviceId: 'device-uuid-1', fields: [], displayFields: [], previousZoneId: 'zone-uuid-a' };
      const record = ZctrlRecord.fromRow({
        id: 'device-uuid-1',
        supplierId: 'org-1',
        role: 'Bridge',
        name: 'Zctrl-01',
        nickname: 'edge-02',
        systemSerial: null,
        chassisSerial: null,
        assetTag: null,
        description: null,
        status: 'ACTIVE',
        deviceModelId: null,
        zoneId: 'zone-uuid-a',
        deletedAt: null,
      });
      const update = vi.spyOn(ZctrlRecord, 'updateByDeviceId').mockResolvedValue({ record, change });
      mockPrismaClient.device.findUnique.mockResolvedValue(mockZctrlDevice({ nickname: 'edge-02' }));

      const result = await service.updateZctrl('device-uuid-1', { nickname: 'edge-02' });

      expect(update).toHaveBeenCalledWith('device-uuid-1', { nickname: 'edge-02' });
      expect(effects.applied).toHaveBeenCalledWith(change);
      expect(result.nickname).toBe('edge-02');
    });
  });

  describe('live presence overlay', () => {
    it('marks a zctrl online + leader from a fresh registered_at', async () => {
      mockPrismaClient.device.findUnique.mockResolvedValue(mockZctrlDevice());
      mockRedis.hgetall.mockResolvedValue({ registered_at: String(Date.now() / 1000), is_leader: 'True' });

      const zctrl = await service.getZctrlById('device-uuid-1');

      expect(zctrl.online).toBe(true);
      expect(zctrl.is_leader).toBe(true);
      expect(mockRedis.hgetall).toHaveBeenCalledWith('zone-uuid-a:bridge:instance:Zctrl-01');
    });

    it('marks a zctrl offline when registered_at is stale (missed check-ins)', async () => {
      mockPrismaClient.device.findUnique.mockResolvedValue(mockZctrlDevice());
      mockRedis.hgetall.mockResolvedValue({ registered_at: String(Date.now() / 1000 - 100), is_leader: 'True' });

      const zctrl = await service.getZctrlById('device-uuid-1');

      expect(zctrl.online).toBe(false);
    });

    it('marks a zctrl offline when no presence key exists', async () => {
      mockPrismaClient.device.findUnique.mockResolvedValue(mockZctrlDevice());
      mockRedis.hgetall.mockResolvedValue({});

      const zctrl = await service.getZctrlById('device-uuid-1');

      expect(zctrl.online).toBe(false);
      expect(zctrl.is_leader).toBe(false);
    });
  });

  describe('enrichInterfacePrefixes (via getZctrlById)', () => {
    it('enriches each IP with the most-specific matching zone prefix and populates role', async () => {
      const device = mockZctrlDevice({
        interfaces: [
          {
            name: 'eth0',
            macAddress: 'AA:BB:CC:DD:EE:FF',
            mgmtOnly: false,
            enabled: true,
            markConnected: true,
            type: null,
            ipAddresses: [
              { id: 'ip-1', address: '10.0.0.1/24' },
              { id: 'ip-2', address: '192.168.1.5/24' },
            ],
          },
        ],
      });
      mockPrismaClient.device.findUnique.mockResolvedValue(device);
      mockPrismaClient.$queryRaw.mockResolvedValue([
        { ipId: 'ip-1', prefixId: 'prefix-1', prefix: '10.0.0.0/24', role: 'primary' },
        { ipId: 'ip-2', prefixId: 'prefix-2', prefix: '192.168.1.0/24', role: 'management' },
      ]);

      const zctrl = await service.getZctrlById('device-uuid-1');

      expect(zctrl.interfaces[0].ip_addresses[0].prefix).toEqual({
        id: 'prefix-1',
        prefix: '10.0.0.0/24',
        role: 'primary',
      });
      expect(zctrl.interfaces[0].ip_addresses[1].prefix).toEqual({
        id: 'prefix-2',
        prefix: '192.168.1.0/24',
        role: 'management',
      });
      expect(mockPrismaClient.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('leaves prefix null when no zone prefix contains the IP', async () => {
      mockPrismaClient.device.findUnique.mockResolvedValue(mockZctrlDevice());
      mockPrismaClient.$queryRaw.mockResolvedValue([]);

      const zctrl = await service.getZctrlById('device-uuid-1');

      expect(zctrl.interfaces[0].ip_addresses[0].prefix).toBeNull();
    });

    it('early-returns without querying when zoneId is null', async () => {
      mockPrismaClient.device.findUnique.mockResolvedValue(mockZctrlDevice({ zoneId: null }));

      const zctrl = await service.getZctrlById('device-uuid-1');

      expect(mockPrismaClient.$queryRaw).not.toHaveBeenCalled();
      expect(zctrl.interfaces[0].ip_addresses[0]).not.toHaveProperty('prefix');
    });

    it('early-returns without querying when the zctrl has no interface IPs', async () => {
      mockPrismaClient.device.findUnique.mockResolvedValue(
        mockZctrlDevice({
          interfaces: [
            {
              name: 'eth0',
              macAddress: 'AA:BB:CC:DD:EE:FF',
              mgmtOnly: false,
              enabled: true,
              markConnected: true,
              type: null,
              ipAddresses: [],
            },
          ],
        }),
      );

      await service.getZctrlById('device-uuid-1');

      expect(mockPrismaClient.$queryRaw).not.toHaveBeenCalled();
    });

    it('early-returns without querying when the zctrl has only IPv6 IPs', async () => {
      mockPrismaClient.device.findUnique.mockResolvedValue(
        mockZctrlDevice({
          interfaces: [
            {
              name: 'eth0',
              macAddress: 'AA:BB:CC:DD:EE:FF',
              mgmtOnly: false,
              enabled: true,
              markConnected: true,
              type: null,
              ipAddresses: [{ id: 'ip-v6', address: 'fd00::1/64' }],
            },
          ],
        }),
      );

      const zctrl = await service.getZctrlById('device-uuid-1');

      expect(mockPrismaClient.$queryRaw).not.toHaveBeenCalled();
      expect(zctrl.interfaces[0].ip_addresses[0]).not.toHaveProperty('prefix');
    });

    it('enriches the IPv4 IP but leaves the IPv6 IP without a prefix key on a dual-stack zctrl', async () => {
      mockPrismaClient.device.findUnique.mockResolvedValue(
        mockZctrlDevice({
          interfaces: [
            {
              name: 'eth0',
              macAddress: 'AA:BB:CC:DD:EE:FF',
              mgmtOnly: false,
              enabled: true,
              markConnected: true,
              type: null,
              ipAddresses: [
                { id: 'ip-v4', address: '10.0.0.1/24' },
                { id: 'ip-v6', address: 'fd00::1/64' },
              ],
            },
          ],
        }),
      );
      mockPrismaClient.$queryRaw.mockResolvedValue([
        { ipId: 'ip-v4', prefixId: 'prefix-1', prefix: '10.0.0.0/24', role: 'primary' },
      ]);

      const zctrl = await service.getZctrlById('device-uuid-1');

      expect(mockPrismaClient.$queryRaw).toHaveBeenCalledTimes(1);
      expect(zctrl.interfaces[0].ip_addresses[0].prefix).toEqual({
        id: 'prefix-1',
        prefix: '10.0.0.0/24',
        role: 'primary',
      });
      expect(zctrl.interfaces[0].ip_addresses[1]).not.toHaveProperty('prefix');
    });

    it('logs a warning and omits prefixes when $queryRaw fails (catch path)', async () => {
      mockPrismaClient.device.findUnique.mockResolvedValue(mockZctrlDevice());
      mockPrismaClient.$queryRaw.mockRejectedValue(new Error('DB connection lost'));

      const zctrl = await service.getZctrlById('device-uuid-1');

      expect(zctrl.id).toBe('device-uuid-1');
      expect(zctrl.interfaces[0].ip_addresses[0]).not.toHaveProperty('prefix');
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('enrichInterfacePrefixes failed'));
    });
  });
});
