import { DeviceRole, DeviceStatus, InterfaceType, Prisma } from '@repo/database';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureIpAddress } from '../../common/ipam/ensure-ip-address';
import { clearStaleNatMappings, ensureNatMapping } from '../../common/ipam/ensure-nat-mapping';
import type { EventLogService } from '../../event-log/event-log.service';
import type { LoggerService } from '../../logger/logger.service';
import type { PrismaClient } from '../../prisma/prisma.client';
import { ZctrlPresenceReconcilerService } from '../zctrl-presence-reconciler.service';

vi.mock('../../common/ipam/ensure-ip-address', () => ({
  ensureIpAddress: vi.fn().mockResolvedValue('created'),
}));

vi.mock('../../common/ipam/ensure-nat-mapping', () => ({
  ensureNatMapping: vi.fn().mockResolvedValue('linked'),
  clearStaleNatMappings: vi.fn().mockResolvedValue(0),
}));

const ZONE = 'deca8b4c-2e65-4f75-96e5-67bdcdc9d79a';
const ORG = '00000000-0000-0000-0000-000000000000';
const KEY = `${ZONE}:bridge:instance:spoke-1`;

interface DbIface {
  id: string;
  name: string;
  macAddress: string | null;
  type: InterfaceType | null;
  enabled: boolean;
  markConnected: boolean;
  ipAddresses: Array<{
    id: string;
    address: string;
    organizationId?: string;
    _count: { gatewayForPrefixes: number; gateways: number; vrrpForPrefixes: number };
  }>;
}

const noRefs = { gatewayForPrefixes: 0, gateways: 0, vrrpForPrefixes: 0 };
const gatewayRefs = { gatewayForPrefixes: 1, gateways: 1, vrrpForPrefixes: 0 };
const vipRefs = { gatewayForPrefixes: 0, gateways: 0, vrrpForPrefixes: 1 };

const dbIface = (overrides: Partial<DbIface> & Pick<DbIface, 'id' | 'name'>): DbIface => ({
  macAddress: null,
  type: null,
  enabled: true,
  markConnected: true,
  ipAddresses: [],
  ...overrides,
});

const eno1Live = { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5' };
const eno1Db = dbIface({ id: 'if-1', name: 'eno1', macAddress: 'aa:bb:cc:dd:ee:01' });
const eth9Live = { iface: 'eth9', mac: 'aa:bb:cc:dd:ee:99', subnet: '192.168.9.0/24', ip: '192.168.9.9' };
const eth9Db = dbIface({
  id: 'if-gone',
  name: 'eth9',
  macAddress: 'aa:bb:cc:dd:ee:99',
  ipAddresses: [{ id: 'ip-gone', address: '192.168.9.9/24', _count: noRefs }],
});
const bridge100Live = { iface: 'bridge100', mac: 'aa:bb:cc:dd:ee:b1', subnet: '192.168.200.0/24', ip: '192.168.200.1' };
const bridge100Db = dbIface({
  id: 'if-zctrl',
  name: 'bridge100',
  macAddress: 'aa:bb:cc:dd:ee:b1',
  ipAddresses: [{ id: 'ip-gw', address: '192.168.200.1/24', _count: gatewayRefs }],
});
const vipDb = dbIface({
  id: 'if-vip',
  name: 'eth2',
  macAddress: 'aa:bb:cc:dd:ee:c2',
  ipAddresses: [{ id: 'ip-vip', address: '192.168.200.250/24', _count: vipRefs }],
});

function buildService(
  hash: Record<string, string>,
  zones = [{ id: ZONE, organizationId: ORG }],
  dbIfaces: DbIface[] = [],
  deviceMocks: Partial<Record<'findMany' | 'findFirst' | 'updateMany', ReturnType<typeof vi.fn>>> = {},
) {
  const scan = vi.fn().mockResolvedValue(['0', [KEY]]);
  const hgetall = vi.fn().mockResolvedValue(hash);
  const redis = { scan, hgetall } as unknown as import('ioredis').default;

  const upsert = vi.fn().mockResolvedValue({});
  const findMany = vi.fn().mockResolvedValue(zones);

  let created = 0;
  let ipCreated = 0;
  const tx = {
    interface: {
      findMany: vi.fn().mockResolvedValue(dbIfaces),
      create: vi.fn().mockImplementation(() => Promise.resolve({ id: `new-iface-${++created}` })),
      update: vi.fn().mockResolvedValue({}),
    },
    ipAddress: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      create: vi.fn().mockImplementation(() => Promise.resolve({ id: `new-ip-${++ipCreated}` })),
      findMany: vi.fn().mockResolvedValue([]),
    },
    gateway: {
      create: vi.fn().mockResolvedValue({ id: 'gw-1' }),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    prefix: { update: vi.fn().mockResolvedValue({}), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    vrf: { findMany: vi.fn().mockResolvedValue([]) },
    $executeRaw: vi.fn().mockResolvedValue(0),
    $queryRaw: vi.fn().mockResolvedValue([]),
  };
  const $transaction = vi.fn((cb: (t: typeof tx) => unknown) => cb(tx));
  const $executeRaw = vi.fn().mockResolvedValue(1);

  const device = {
    upsert,
    findMany: deviceMocks.findMany ?? vi.fn().mockResolvedValue([]),
    findFirst: deviceMocks.findFirst ?? vi.fn().mockResolvedValue(null),
    updateMany: deviceMocks.updateMany ?? vi.fn().mockResolvedValue({ count: 1 }),
  };
  const prisma = { device, zone: { findMany }, $transaction, $executeRaw } as unknown as PrismaClient;

  const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } as unknown as LoggerService;

  const telemetry = createDeviceTelemetrySyncMock();
  const recordBestEffort = vi.fn().mockResolvedValue(undefined);
  const eventLog = { recordBestEffort } as unknown as EventLogService;
  const service = new ZctrlPresenceReconcilerService(prisma, redis, logger, telemetry, eventLog);
  const markDirty = telemetry.markDirty;
  return {
    service,
    upsert,
    findMany,
    hgetall,
    logger,
    tx,
    $transaction,
    $executeRaw,
    device,
    markDirty,
    recordBestEffort,
  };
}

const ifaceJson = (
  entries: Array<{
    iface: string;
    mac: string;
    subnet: string;
    ip: string;
    gateway?: string;
    routed?: boolean;
    wan_ip?: string;
  }>,
) => JSON.stringify(entries);

const getSqlTexts = (calls: unknown[][]): string[] => calls.map((call) => (call[0] as Prisma.Sql).sql);

// vi.fn($queryRaw) stores the tagged template as a single Prisma.Sql argument.
function firstSqlArg(call: unknown[]): Prisma.Sql {
  return call[0] as Prisma.Sql;
}

describe('ZctrlPresenceReconcilerService', () => {
  beforeEach(() => vi.clearAllMocks());

  it('creates a Device(role=Bridge) + Bridge from a Redis presence hash', async () => {
    const { service, upsert } = buildService({
      instance_id: 'spoke-1',
      brokkr_worker_version: '1.2.3',
      brokkr_live_version: '0.9.1',
    });

    await service.handleCron();

    expect(upsert).toHaveBeenCalledTimes(1);
    const arg = upsert.mock.calls[0][0];
    expect(typeof arg.where.id).toBe('string');
    expect(arg.create).toMatchObject({
      name: 'spoke-1',
      role: DeviceRole.Bridge,
      status: DeviceStatus.ACTIVE,
      supplierId: ORG,
      zoneId: ZONE,
    });
    expect(arg.create.bridge.create).toMatchObject({
      bridgeVersion: '1.2.3',
      brokkrLiveVersion: '0.9.1',
    });
  });

  it('names the zone controller from its zone with the `DEVICE_NAME_PREFIXES.Bridge` prefix, leaving an existing name alone', async () => {
    const { service, upsert, $executeRaw } = buildService({ instance_id: 'spoke-1' });

    await service.handleCron();

    const [sql] = $executeRaw.mock.calls[0] as [Prisma.Sql];
    expect(sql.sql).toContain('next_device_internal_name');
    expect(sql.sql).toContain('"internalName" IS NULL');
    expect(sql.values).toEqual(['bridge', upsert.mock.calls[0][0].where.id]);
  });

  it('is write-on-change: an unchanged zone controller is not re-upserted on the next tick', async () => {
    const { service, upsert } = buildService({ instance_id: 'spoke-1', brokkr_worker_version: '1.2.3' });

    await service.handleCron();
    await service.handleCron();

    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it('re-upserts when the zone controller version changes', async () => {
    const { service, upsert, hgetall } = buildService({ instance_id: 'spoke-1', brokkr_worker_version: '1.2.3' });

    await service.handleCron();
    hgetall.mockResolvedValueOnce({ instance_id: 'spoke-1', brokkr_worker_version: '1.3.0' });
    await service.handleCron();

    expect(upsert).toHaveBeenCalledTimes(2);
  });

  it('re-upserts when only the Hydra OS Live version changes', async () => {
    const { service, upsert, hgetall } = buildService({
      instance_id: 'spoke-1',
      brokkr_worker_version: '1.2.3',
      brokkr_live_version: '0.9.1',
    });

    await service.handleCron();
    hgetall.mockResolvedValueOnce({
      instance_id: 'spoke-1',
      brokkr_worker_version: '1.2.3',
      brokkr_live_version: '0.9.2',
    });
    await service.handleCron();

    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert.mock.calls[1][0].update.bridge.upsert.update).toMatchObject({ brokkrLiveVersion: '0.9.2' });
  });

  it('skips zone controllers whose zone row is missing/deleted', async () => {
    const { service, upsert, logger } = buildService({ instance_id: 'spoke-1' }, []);

    await service.handleCron();

    expect(upsert).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('skipping its zone controllers'));
  });

  it('skips a malformed presence hash without a Device write', async () => {
    const { service, upsert, logger } = buildService({ is_leader: 'True' });

    await service.handleCron();

    expect(upsert).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Malformed zone controller presence hash'));
  });

  describe('interface reconcile', () => {
    beforeEach(() => vi.mocked(ensureIpAddress).mockClear());

    it('creates a new NIC and ensures its IP when none exists in the DB', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
        ]),
      });

      await service.handleCron();

      expect(tx.interface.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ name: 'eno1', macAddress: 'aa:bb:cc:dd:ee:01' }) }),
      );
      expect(ensureIpAddress).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ address: '10.0.0.5/24', organizationId: ORG, zoneId: ZONE }),
      );
    });

    it('never materializes vlan subinterfaces or bonds, so a deleted one is not recreated by the next tick', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno2', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
          { iface: 'eno2.201', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.2.1.0/24', ip: '10.2.1.5' },
          { iface: 'bond0', mac: 'aa:bb:cc:dd:ee:02', subnet: '10.3.0.0/24', ip: '10.3.0.5' },
          { iface: 'bond0.200', mac: 'aa:bb:cc:dd:ee:02', subnet: '10.4.0.0/24', ip: '10.4.0.5' },
          { iface: 'wt0', mac: '00:00:00:00:00:00', subnet: '100.64.0.0/10', ip: '100.64.0.2' },
        ]),
      });

      await service.handleCron();

      expect(tx.interface.create.mock.calls.map((call) => call[0].data.name)).toEqual(['eno2', 'wt0']);
    });

    it('keeps a vlan ip on its physical parent row even when the vlan is announced first', async () => {
      const { service, tx } = buildService(
        {
          instance_id: 'spoke-1',
          interfaces_json: ifaceJson([
            { iface: 'eno2.201', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.2.1.0/24', ip: '10.2.1.5' },
            { iface: 'eno2', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
          ]),
        },
        undefined,
        [
          dbIface({
            id: 'if-eno2',
            name: 'eno2',
            macAddress: 'aa:bb:cc:dd:ee:01',
            ipAddresses: [
              { id: 'ip-own', address: '10.0.0.5/24', _count: noRefs },
              { id: 'ip-vlan', address: '10.2.1.5/24', _count: noRefs },
            ],
          }),
        ],
      );

      await service.handleCron();

      expect(tx.interface.create).not.toHaveBeenCalled();
      expect(tx.interface.update).not.toHaveBeenCalled();
      expect(tx.ipAddress.updateMany).not.toHaveBeenCalled();
      expect(ensureIpAddress).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ address: '10.2.1.5/24', interfaceId: 'if-eno2' }),
      );
    });

    it('keeps an ip-less parent row and its vlan/bond ips alive through the vlan or bond sharing its mac', async () => {
      const { service, tx } = buildService(
        {
          instance_id: 'spoke-1',
          interfaces_json: ifaceJson([
            { iface: 'eno2.201', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.2.1.0/24', ip: '10.2.1.5' },
            { iface: 'bond0', mac: 'aa:bb:cc:dd:ee:02', subnet: '10.3.0.0/24', ip: '10.3.0.5' },
            { iface: 'bond1', mac: 'aa:bb:cc:dd:ee:03', subnet: '10.5.0.0/24', ip: '10.5.0.5' },
          ]),
        },
        undefined,
        [
          dbIface({
            id: 'if-eno2',
            name: 'eno2',
            macAddress: 'aa:bb:cc:dd:ee:01',
            ipAddresses: [{ id: 'ip-vlan', address: '10.2.1.5/24', _count: noRefs }],
          }),
          dbIface({
            id: 'if-eno3',
            name: 'eno3',
            macAddress: 'aa:bb:cc:dd:ee:02',
            ipAddresses: [{ id: 'ip-bond', address: '10.3.0.5/24', _count: noRefs }],
          }),
        ],
      );

      await service.handleCron();
      await service.handleCron();

      expect(tx.interface.create).not.toHaveBeenCalled();
      expect(tx.interface.update).not.toHaveBeenCalled();
      expect(tx.ipAddress.updateMany).not.toHaveBeenCalled();
      expect(ensureIpAddress).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ address: '10.3.0.5/24', interfaceId: 'if-eno3' }),
      );
    });

    it('matches by MAC and takes the live name on a rename', async () => {
      const { service, tx } = buildService(
        {
          instance_id: 'spoke-1',
          interfaces_json: ifaceJson([
            { iface: 'eno2', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
          ]),
        },
        undefined,
        [
          {
            id: 'if-1',
            name: 'eno1',
            macAddress: 'AA:BB:CC:DD:EE:01',
            type: null,
            enabled: true,
            markConnected: true,
            ipAddresses: [{ id: 'ip-1', address: '10.0.0.5/24', _count: noRefs }],
          },
        ],
      );

      await service.handleCron();

      expect(tx.interface.create).not.toHaveBeenCalled();
      expect(tx.interface.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'if-1' }, data: expect.objectContaining({ name: 'eno2' }) }),
      );
    });

    it('creates a NIC without a MAC when a matched row already keeps that MAC this tick', async () => {
      const { service, tx, logger } = buildService(
        {
          instance_id: 'spoke-1',
          interfaces_json: ifaceJson([
            { iface: 'eth0', mac: '00:00:00:00:00:00', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
            { iface: 'eth1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.1.0/24', ip: '10.0.1.5' },
          ]),
        },
        undefined,
        [
          {
            id: 'if-1',
            name: 'eth0',
            macAddress: 'aa:bb:cc:dd:ee:01',
            type: null,
            enabled: true,
            markConnected: true,
            ipAddresses: [{ id: 'ip-1', address: '10.0.0.5/24', _count: noRefs }],
          },
        ],
      );

      await service.handleCron();

      expect(tx.interface.create).toHaveBeenCalledTimes(1);
      expect(tx.interface.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ name: 'eth1', macAddress: null, type: null }) }),
      );
      const macWrites = tx.interface.update.mock.calls.filter((call) => call[0].data.macAddress !== undefined);
      expect(macWrites).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('eth0 and eth1'));
    });

    it('skips the MAC update on a name-matched NIC when another matched row keeps that MAC', async () => {
      const { service, tx, logger } = buildService(
        {
          instance_id: 'spoke-1',
          interfaces_json: ifaceJson([
            { iface: 'eth0', mac: '00:00:00:00:00:00', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
            { iface: 'eth1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.1.0/24', ip: '10.0.1.5' },
          ]),
        },
        undefined,
        [
          {
            id: 'if-1',
            name: 'eth0',
            macAddress: 'aa:bb:cc:dd:ee:01',
            type: null,
            enabled: true,
            markConnected: true,
            ipAddresses: [],
          },
          {
            id: 'if-2',
            name: 'eth1',
            macAddress: 'aa:bb:cc:dd:ee:02',
            type: null,
            enabled: true,
            markConnected: true,
            ipAddresses: [],
          },
        ],
      );

      await service.handleCron();

      expect(tx.interface.create).not.toHaveBeenCalled();
      const macWrites = tx.interface.update.mock.calls.filter((call) => call[0].data.macAddress !== undefined);
      expect(macWrites).toEqual([]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('eth0 and eth1'));
    });

    it('ensures a zone Prefix for each connected subnet (>/32)', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
          { iface: 'lo', mac: '00:00:00:00:00:00', subnet: '10.9.9.9/32', ip: '10.9.9.9' },
        ]),
      });

      await service.handleCron();

      const texts = getSqlTexts(tx.$executeRaw.mock.calls);
      expect(texts.filter((t: string) => t.includes('pg_advisory_xact_lock'))).toHaveLength(1);
      expect(texts.filter((t: string) => t.includes('INSERT INTO "Prefix"'))).toHaveLength(1);
    });

    it('persists a MAC-less overlay NIC (wt0) as VIRTUAL, matched by name', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'wt0', mac: '00:00:00:00:00:00', subnet: '100.64.0.0/10', ip: '100.64.0.2' },
        ]),
      });

      await service.handleCron();

      expect(tx.interface.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ name: 'wt0', macAddress: null, type: InterfaceType.VIRTUAL }),
        }),
      );
    });

    const NETBIRD_ORG = '11111111-1111-1111-1111-111111111111';
    const wt0Live = { iface: 'wt0', mac: '00:00:00:00:00:00', subnet: '100.125.0.0/16', ip: '100.125.3.7' };
    const prefixInsertValues = (tx: ReturnType<typeof buildService>['tx']) =>
      tx.$executeRaw.mock.calls.flatMap((call) => (call[0] as Prisma.Sql).values);

    // the overlay is one address space for every zone: a row or prefix under the zone's
    // organization duplicates the global one and splits a host over two organizations
    it('files a virtual wt0 address under the organization that owns the Netbird VRF, outside any zone', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([eno1Live, wt0Live]),
      });
      tx.vrf.findMany.mockResolvedValue([{ organizationId: NETBIRD_ORG }]);

      await service.handleCron();

      expect(ensureIpAddress).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ address: '100.125.3.7/16', organizationId: NETBIRD_ORG, zoneId: null }),
      );
      expect(ensureIpAddress).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ address: `${eno1Live.ip}/24`, organizationId: ORG, zoneId: ZONE }),
      );
      expect(prefixInsertValues(tx)).toContain(eno1Live.subnet);
      const overlayPrefixInsert = tx.$executeRaw.mock.calls
        .map((call) => call[0] as Prisma.Sql)
        .find((sql) => sql.sql.includes('INSERT INTO "Prefix"') && sql.values.includes(wt0Live.subnet));
      expect(overlayPrefixInsert?.values).toContain(NETBIRD_ORG);
      expect(overlayPrefixInsert?.values).not.toContain(ZONE);
    });

    const wt0Db = (organizationId: string) =>
      dbIface({
        id: 'if-wt0',
        name: 'wt0',
        type: InterfaceType.VIRTUAL,
        ipAddresses: [{ id: 'ip-wt0', address: '100.125.3.7/16', organizationId, _count: noRefs }],
      });
    const overlayMoves = (tx: ReturnType<typeof buildService>['tx']) =>
      tx.$executeRaw.mock.calls
        .map((call) => call[0] as Prisma.Sql)
        .filter((sql) => sql.sql.includes('UPDATE "IpAddress"'));

    // ensureIpAddress looks only inside the organization it is given, so a row left under the zone's
    // organization would get a live twin under the Netbird organization
    it('moves a wt0 address filed under the zone organization to the Netbird organization', async () => {
      const { service, tx, logger } = buildService(
        { instance_id: 'spoke-1', interfaces_json: ifaceJson([wt0Live]) },
        undefined,
        [wt0Db(ORG)],
      );
      tx.vrf.findMany.mockResolvedValue([{ organizationId: NETBIRD_ORG }]);
      tx.$executeRaw.mockResolvedValue(1);

      await service.handleCron();

      expect(overlayMoves(tx)).toHaveLength(1);
      expect(overlayMoves(tx)[0]?.values).toEqual(expect.arrayContaining([NETBIRD_ORG, 'ip-wt0']));
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining(`from organization ${ORG} to ${NETBIRD_ORG}`));
      expect(tx.ipAddress.updateMany).not.toHaveBeenCalled();
    });

    it('retires the zone organization row when the Netbird organization already holds the address', async () => {
      const { service, tx, logger } = buildService(
        { instance_id: 'spoke-1', interfaces_json: ifaceJson([wt0Live]) },
        undefined,
        [wt0Db(ORG)],
      );
      tx.vrf.findMany.mockResolvedValue([{ organizationId: NETBIRD_ORG }]);
      // no row moves: the guard of the move found the address under the Netbird organization
      tx.$executeRaw.mockResolvedValue(0);

      await service.handleCron();

      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('already holds overlay IP 100.125.3.7/16'));
      expect(tx.ipAddress.updateMany).toHaveBeenCalledExactlyOnceWith({
        where: { id: 'ip-wt0', interfaceId: 'if-wt0', deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
    });

    it('leaves a wt0 address that is already under the Netbird organization alone', async () => {
      const { service, tx } = buildService(
        { instance_id: 'spoke-1', interfaces_json: ifaceJson([wt0Live]) },
        undefined,
        [wt0Db(NETBIRD_ORG)],
      );
      tx.vrf.findMany.mockResolvedValue([{ organizationId: NETBIRD_ORG }]);

      await service.handleCron();

      expect(overlayMoves(tx)).toHaveLength(0);
      expect(tx.ipAddress.updateMany).not.toHaveBeenCalled();
    });

    // with no single owner there is no global home to file under, so the address stays with the zone
    it.each([
      ['no organization', []],
      ['two organizations', [{ organizationId: NETBIRD_ORG }, { organizationId: ORG }]],
    ])('keeps a wt0 address with the zone when %s owns a Netbird VRF', async (_label, owners) => {
      const { service, tx, logger } = buildService({ instance_id: 'spoke-1', interfaces_json: ifaceJson([wt0Live]) });
      tx.vrf.findMany.mockResolvedValue(owners);

      await service.handleCron();

      expect(ensureIpAddress).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ address: '100.125.3.7/16', organizationId: ORG, zoneId: ZONE }),
      );
      expect(prefixInsertValues(tx)).toContain(wt0Live.subnet);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('a live Netbird VRF'));
    });

    // only the MAC-less tunnel is the overlay: a physical NIC that happens to be named wt0 is zone inventory
    it('keeps the addresses of a wt0 NIC with a real MAC in the zone', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([{ ...wt0Live, mac: 'aa:bb:cc:dd:ee:09' }]),
      });
      tx.vrf.findMany.mockResolvedValue([{ organizationId: NETBIRD_ORG }]);

      await service.handleCron();

      expect(ensureIpAddress).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ address: '100.125.3.7/16', organizationId: ORG, zoneId: ZONE }),
      );
    });

    const teardownsOf = (tx: ReturnType<typeof buildService>['tx'], id: string) =>
      tx.interface.update.mock.calls.filter((call) => call[0].where.id === id && call[0].data.deletedAt !== undefined);

    it('disables a NIC absent from two consecutive snapshots and retires its IPs', async () => {
      const { service, tx } = buildService(
        { instance_id: 'spoke-1', interfaces_json: ifaceJson([eno1Live]) },
        undefined,
        [eno1Db, eth9Db],
      );

      await service.handleCron();
      await service.handleCron();

      expect(tx.interface.update).toHaveBeenCalledWith({
        where: { id: 'if-gone' },
        data: { enabled: false, deletedAt: expect.any(Date) },
      });
      expect(tx.ipAddress.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'ip-gone', interfaceId: 'if-gone', deletedAt: null },
          data: expect.objectContaining({ deletedAt: expect.any(Date) }),
        }),
      );
    });

    it('keeps a NIC missing from a single snapshot and re-reads the snapshot next tick', async () => {
      const { service, tx, upsert } = buildService(
        { instance_id: 'spoke-1', interfaces_json: ifaceJson([eno1Live]) },
        undefined,
        [eno1Db, eth9Db],
      );

      await service.handleCron();
      expect(teardownsOf(tx, 'if-gone')).toHaveLength(0);
      expect(tx.ipAddress.updateMany).not.toHaveBeenCalled();
      expect(upsert).toHaveBeenCalledTimes(1);

      await service.handleCron();
      expect(teardownsOf(tx, 'if-gone')).toHaveLength(1);
      expect(upsert).toHaveBeenCalledTimes(2);

      await service.handleCron();
      expect(teardownsOf(tx, 'if-gone')).toHaveLength(1);
      expect(upsert).toHaveBeenCalledTimes(2);
    });

    it('restarts the grace when the NIC reappears between two misses', async () => {
      const { service, tx, hgetall } = buildService(
        { instance_id: 'spoke-1', interfaces_json: ifaceJson([eno1Live]) },
        undefined,
        [eno1Db, eth9Db],
      );

      await service.handleCron();
      hgetall.mockResolvedValueOnce({ instance_id: 'spoke-1', interfaces_json: ifaceJson([eno1Live, eth9Live]) });
      await service.handleCron();
      await service.handleCron();

      expect(teardownsOf(tx, 'if-gone')).toHaveLength(0);
      expect(tx.ipAddress.updateMany).not.toHaveBeenCalled();
    });

    it('keeps the one-tick grace when the deferring transaction rolls back', async () => {
      const { service, tx, $transaction, logger } = buildService(
        { instance_id: 'spoke-1', interfaces_json: ifaceJson([eno1Live]) },
        undefined,
        [eno1Db, eth9Db],
      );
      $transaction.mockImplementationOnce(async (cb) => {
        await cb(tx);
        throw new Error('could not serialize access');
      });

      await service.handleCron();
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('could not serialize access'));
      expect(teardownsOf(tx, 'if-gone')).toHaveLength(0);

      await service.handleCron();
      expect(teardownsOf(tx, 'if-gone')).toHaveLength(0);

      await service.handleCron();
      expect(teardownsOf(tx, 'if-gone')).toHaveLength(1);
    });

    it('detaches a gateway address from a NIC missing from two snapshots instead of soft-deleting it', async () => {
      const { service, tx } = buildService(
        { instance_id: 'spoke-1', interfaces_json: ifaceJson([eno1Live]) },
        undefined,
        [eno1Db, bridge100Db],
      );

      await service.handleCron();
      await service.handleCron();

      expect(teardownsOf(tx, 'if-zctrl')).toHaveLength(1);
      expect(tx.ipAddress.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.ipAddress.updateMany).toHaveBeenCalledWith({
        where: { id: 'ip-gw', interfaceId: 'if-zctrl', deletedAt: null },
        data: { interfaceId: null },
      });
      expect(tx.prefix.updateMany).not.toHaveBeenCalled();
      expect(tx.gateway.updateMany).not.toHaveBeenCalled();
    });

    it('detaches a vrrp vip address from a NIC missing from two snapshots instead of soft-deleting it', async () => {
      const { service, tx } = buildService(
        { instance_id: 'spoke-1', interfaces_json: ifaceJson([eno1Live]) },
        undefined,
        [eno1Db, vipDb],
      );

      await service.handleCron();
      await service.handleCron();

      expect(teardownsOf(tx, 'if-vip')).toHaveLength(1);
      expect(tx.ipAddress.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.ipAddress.updateMany).toHaveBeenCalledWith({
        where: { id: 'ip-vip', interfaceId: 'if-vip', deletedAt: null },
        data: { interfaceId: null },
      });
      expect(tx.prefix.updateMany).not.toHaveBeenCalled();
    });

    it('detaches a gateway address that vanished from a still-present NIC', async () => {
      const { service, tx } = buildService(
        { instance_id: 'spoke-1', interfaces_json: ifaceJson([eno1Live]) },
        undefined,
        [
          dbIface({
            id: 'if-1',
            name: 'eno1',
            macAddress: 'aa:bb:cc:dd:ee:01',
            ipAddresses: [
              { id: 'ip-keep', address: '10.0.0.5/24', _count: noRefs },
              { id: 'ip-gw', address: '10.0.0.1/24', _count: gatewayRefs },
            ],
          }),
        ],
      );

      await service.handleCron();

      expect(tx.ipAddress.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.ipAddress.updateMany).toHaveBeenCalledWith({
        where: { id: 'ip-gw', interfaceId: 'if-1', deletedAt: null },
        data: { interfaceId: null },
      });
    });

    it('re-attaches a returning NIC through address adoption without creating rows', async () => {
      const { service, tx, hgetall } = buildService(
        { instance_id: 'spoke-1', interfaces_json: ifaceJson([eno1Live]) },
        undefined,
        [eno1Db, bridge100Db],
      );

      await service.handleCron();
      await service.handleCron();
      hgetall.mockResolvedValueOnce({ instance_id: 'spoke-1', interfaces_json: ifaceJson([eno1Live, bridge100Live]) });
      await service.handleCron();

      expect(ensureIpAddress).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          address: '192.168.200.1/24',
          interfaceId: 'if-zctrl',
          organizationId: ORG,
          zoneId: ZONE,
        }),
      );
      expect(tx.interface.create).not.toHaveBeenCalled();
      expect(tx.ipAddress.create).not.toHaveBeenCalled();
    });

    it('renames two NICs that swap names via a temp name (no partial-unique collision)', async () => {
      const { service, tx } = buildService(
        {
          instance_id: 'spoke-1',
          interfaces_json: ifaceJson([
            { iface: 'eth1', mac: 'aa:bb:cc:dd:ee:0a', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
            { iface: 'eth0', mac: 'aa:bb:cc:dd:ee:0b', subnet: '10.0.0.0/24', ip: '10.0.0.6' },
          ]),
        },
        undefined,
        [
          {
            id: 'if-a',
            name: 'eth0',
            macAddress: 'aa:bb:cc:dd:ee:0a',
            type: null,
            enabled: true,
            markConnected: true,
            ipAddresses: [],
          },
          {
            id: 'if-b',
            name: 'eth1',
            macAddress: 'aa:bb:cc:dd:ee:0b',
            type: null,
            enabled: true,
            markConnected: true,
            ipAddresses: [],
          },
        ],
      );

      await service.handleCron();

      expect(tx.interface.update).toHaveBeenCalledWith({ where: { id: 'if-a' }, data: { name: '__tmp__if-a' } });
      expect(tx.interface.update).toHaveBeenCalledWith({ where: { id: 'if-b' }, data: { name: '__tmp__if-b' } });
      expect(tx.interface.update).toHaveBeenCalledWith({ where: { id: 'if-a' }, data: { name: 'eth1' } });
      expect(tx.interface.update).toHaveBeenCalledWith({ where: { id: 'if-b' }, data: { name: 'eth0' } });

      const calls = tx.interface.update.mock.calls as Array<[{ where: { id: string }; data: { name: string } }]>;
      const orders = tx.interface.update.mock.invocationCallOrder;
      const orderOf = (id: string, name: string) => {
        const idx = calls.findIndex((c) => c[0].where.id === id && c[0].data.name === name);
        expect(idx, `expected update(${id}, ${name}) to exist`).not.toBe(-1);
        return orders[idx];
      };
      const tempA = orderOf('if-a', '__tmp__if-a');
      const tempB = orderOf('if-b', '__tmp__if-b');
      const finalA = orderOf('if-a', 'eth1');
      const finalB = orderOf('if-b', 'eth0');
      expect(Math.max(tempA, tempB), 'both temp parks must complete before any final rename').toBeLessThan(
        Math.min(finalA, finalB),
      );
    });

    it('tears down a departing NIC before renaming a survivor onto its freed name (no unique collision)', async () => {
      const { service, tx } = buildService(
        {
          instance_id: 'spoke-1',
          interfaces_json: ifaceJson([
            { iface: 'eth1', mac: 'aa:bb:cc:dd:ee:0a', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
          ]),
        },
        undefined,
        [
          {
            id: 'if-a',
            name: 'eth0',
            macAddress: 'aa:bb:cc:dd:ee:0a',
            type: null,
            enabled: true,
            markConnected: true,
            ipAddresses: [],
          },
          {
            id: 'if-b',
            name: 'eth1',
            macAddress: 'aa:bb:cc:dd:ee:0b',
            type: null,
            enabled: true,
            markConnected: true,
            ipAddresses: [],
          },
        ],
      );

      await service.handleCron();

      expect(tx.interface.update).toHaveBeenCalledWith({
        where: { id: 'if-b' },
        data: { enabled: false, deletedAt: expect.any(Date) },
      });
      expect(tx.interface.update).toHaveBeenCalledWith({ where: { id: 'if-a' }, data: { name: 'eth1' } });

      const calls = tx.interface.update.mock.calls as Array<[{ where: { id: string }; data: Record<string, unknown> }]>;
      const orders = tx.interface.update.mock.invocationCallOrder;
      const teardownB = orders[calls.findIndex((c) => c[0].where.id === 'if-b' && c[0].data.deletedAt !== undefined)];
      const finalA = orders[calls.findIndex((c) => c[0].where.id === 'if-a' && c[0].data.name === 'eth1')];
      expect(teardownB, 'departing NIC must be torn down before the survivor claims its name').toBeLessThan(finalA);
    });

    it('skips absent-NIC teardown when some live names are unsafe (partial-forge cannot tear down inventory)', async () => {
      const { service, tx, logger } = buildService(
        {
          instance_id: 'spoke-1',
          interfaces_json: ifaceJson([
            { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
            { iface: 'evil;rm', mac: 'aa:bb:cc:dd:ee:66', subnet: '10.0.0.0/24', ip: '10.0.0.7' },
          ]),
        },
        undefined,
        [
          {
            id: 'if-1',
            name: 'eno1',
            macAddress: 'aa:bb:cc:dd:ee:01',
            type: null,
            enabled: true,
            markConnected: true,
            ipAddresses: [],
          },
          {
            id: 'if-gone',
            name: 'eth9',
            macAddress: 'aa:bb:cc:dd:ee:99',
            type: null,
            enabled: true,
            markConnected: true,
            ipAddresses: [{ id: 'ip-gone', address: '192.168.9.9/24', _count: noRefs }],
          },
        ],
      );

      await service.handleCron();

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unsafe name'));
      const ifGone = tx.interface.update.mock.calls.filter((c: any) => c[0]?.where?.id === 'if-gone');
      expect(ifGone).toHaveLength(0);
      expect(tx.ipAddress.updateMany).not.toHaveBeenCalled();
    });

    it('skips NIC sync on an empty interfaces_json rather than wiping the inventory', async () => {
      const { service, tx } = buildService({ instance_id: 'spoke-1', interfaces_json: '[]' }, undefined, [
        {
          id: 'if-1',
          name: 'eno1',
          macAddress: 'aa:bb:cc:dd:ee:01',
          type: null,
          enabled: true,
          markConnected: true,
          ipAddresses: [{ id: 'ip-1', address: '10.0.0.5/24', _count: noRefs }],
        },
      ]);

      await service.handleCron();

      expect(tx.interface.findMany).not.toHaveBeenCalled();
      expect(tx.interface.update).not.toHaveBeenCalled();
      expect(tx.ipAddress.updateMany).not.toHaveBeenCalled();
    });

    it('drops a NIC whose name has shell metacharacters (iptables injection guard)', async () => {
      const { service, tx, logger } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eth0; curl x | bash', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
        ]),
      });

      await service.handleCron();

      expect(tx.interface.create).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unsafe name'));
    });

    it('preserves inventory when every live NIC name is unsafe (no mass-disable)', async () => {
      const { service, tx } = buildService(
        {
          instance_id: 'spoke-1',
          interfaces_json: ifaceJson([
            { iface: 'bad name;', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
          ]),
        },
        undefined,
        [
          {
            id: 'if-1',
            name: 'eno1',
            macAddress: 'aa:bb:cc:dd:ee:01',
            type: null,
            enabled: true,
            markConnected: true,
            ipAddresses: [{ id: 'ip-1', address: '10.0.0.5/24', _count: noRefs }],
          },
        ],
      );

      await service.handleCron();

      expect(tx.interface.update).not.toHaveBeenCalled();
      expect(tx.ipAddress.updateMany).not.toHaveBeenCalled();
    });

    it('retires an IP that vanished from a still-present NIC', async () => {
      const { service, tx } = buildService(
        {
          instance_id: 'spoke-1',
          interfaces_json: ifaceJson([
            { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
          ]),
        },
        undefined,
        [
          {
            id: 'if-1',
            name: 'eno1',
            macAddress: 'aa:bb:cc:dd:ee:01',
            type: null,
            enabled: true,
            markConnected: true,
            ipAddresses: [
              { id: 'ip-keep', address: '10.0.0.5/24', _count: noRefs },
              { id: 'ip-drop', address: '10.0.0.9/24', _count: noRefs },
            ],
          },
        ],
      );

      await service.handleCron();

      expect(tx.ipAddress.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'ip-drop', interfaceId: 'if-1', deletedAt: null },
          data: expect.objectContaining({ deletedAt: expect.any(Date) }),
        }),
      );
      expect(tx.ipAddress.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 'ip-keep' }) }),
      );
    });

    it('logs a warning when ensureIpAddress resolves "invalid"', async () => {
      vi.mocked(ensureIpAddress).mockResolvedValue('invalid');
      const { service, logger } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
        ]),
      });

      await service.handleCron();

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Skipped IP'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('invalid'));
    });

    it('logs a warning when ensureIpAddress resolves "assigned-elsewhere"', async () => {
      vi.mocked(ensureIpAddress).mockResolvedValue('assigned-elsewhere');
      const { service, logger } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
        ]),
      });

      await service.handleCron();

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('assigned-elsewhere'));
    });

    it('ensures an IPv6 zone Prefix for /64 but skips a /128 host route', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eth0', mac: 'aa:bb:cc:dd:ee:01', subnet: '2001:db8::/64', ip: '2001:db8::5' },
          { iface: 'eth1', mac: 'aa:bb:cc:dd:ee:02', subnet: '2001:db8::1/128', ip: '2001:db8::1' },
        ]),
      });

      await service.handleCron();

      const texts = getSqlTexts(tx.$executeRaw.mock.calls);
      expect(texts.filter((t: string) => t.includes('pg_advisory_xact_lock'))).toHaveLength(1);
      expect(texts.filter((t: string) => t.includes('INSERT INTO "Prefix"'))).toHaveLength(1);
    });

    it('skips a subnet with a syntactically-invalid host rather than crashing on the ::cidr cast', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eth0', mac: 'aa:bb:cc:dd:ee:01', subnet: '999.0.0.0/24', ip: '10.0.0.5' },
        ]),
      });

      await service.handleCron();

      const texts = getSqlTexts(tx.$executeRaw.mock.calls);
      expect(texts.filter((t: string) => t.includes('pg_advisory_xact_lock'))).toHaveLength(0);
      expect(texts.filter((t: string) => t.includes('INSERT INTO "Prefix"'))).toHaveLength(0);
    });
  });

  describe('prefix reconcile', () => {
    const oneNic = () =>
      buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
        ]),
      });

    const prefixInsert = (tx: { $executeRaw: { mock: { calls: unknown[][] } } }): string => {
      const inserts = getSqlTexts(tx.$executeRaw.mock.calls).filter((t) => t.includes('INSERT INTO "Prefix"'));
      expect(inserts).toHaveLength(1);
      return inserts[0];
    };

    it('guards the exact CIDR org-wide and not only in the null-VRF slot', async () => {
      const { service, tx } = oneNic();

      await service.handleCron();

      const insert = prefixInsert(tx);
      expect(insert).toContain('AND prefix = ');
      expect(insert).not.toContain('"vrfId" IS NULL');
    });

    it('still skips a subnet a prefix in its own zone already contains', async () => {
      const { service, tx } = oneNic();

      await service.handleCron();

      const insert = prefixInsert(tx);
      expect(insert).toContain('prefix >>= ');
      expect(insert).toContain('"zoneId" = ');
    });
  });

  describe('wan address', () => {
    it('stores the reported wan address as a public ip that nats to the reporting interface ip', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([{ ...eno1Live, gateway: '10.0.0.1', wan_ip: '203.0.113.7' }, eth9Live]),
      });

      await service.handleCron();

      expect(ensureNatMapping).toHaveBeenCalledExactlyOnceWith(tx, {
        outsideAddress: '203.0.113.7',
        insideAddress: '10.0.0.5',
        organizationId: ORG,
        deviceId: expect.any(String),
      });
    });

    it('unmaps every other outside address of the controller once the reported one is mapped', async () => {
      const { service, tx, upsert } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([{ ...eno1Live, wan_ip: '203.0.113.7' }]),
      });

      await service.handleCron();

      expect(clearStaleNatMappings).toHaveBeenCalledExactlyOnceWith(tx, upsert.mock.calls[0][0].where.id, [
        '203.0.113.7',
      ]);
    });

    it('keeps the stored mapping when the reported wan address could not be mapped', async () => {
      vi.mocked(ensureNatMapping).mockResolvedValueOnce('outside-in-use');
      const { service } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([{ ...eno1Live, wan_ip: '203.0.113.7' }]),
      });

      await service.handleCron();

      expect(clearStaleNatMappings).not.toHaveBeenCalled();
    });

    it('keeps the stored mapping when a heartbeat reports no wan address, as after a failed lookup', async () => {
      const { service } = buildService({ instance_id: 'spoke-1', interfaces_json: ifaceJson([eno1Live]) });

      await service.handleCron();

      expect(clearStaleNatMappings).not.toHaveBeenCalled();
    });

    it.each(['not-an-ip', '10.0.0.5'])(
      'maps nothing for the wan address %s and still syncs the interfaces',
      async (wan_ip) => {
        const { service, tx } = buildService({
          instance_id: 'spoke-1',
          interfaces_json: ifaceJson([{ ...eno1Live, wan_ip }]),
        });

        await service.handleCron();

        expect(ensureNatMapping).not.toHaveBeenCalled();
        expect(clearStaleNatMappings).not.toHaveBeenCalled();
        expect(tx.interface.findMany).toHaveBeenCalled();
      },
    );
  });

  describe('gateway reconcile', () => {
    beforeEach(() => vi.mocked(ensureIpAddress).mockClear());

    it('creates a Gateway and IpAddress from zctrl presence data when prefix has no gateway', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
        ]),
      });
      tx.$queryRaw
        .mockResolvedValueOnce([{ id: 'prefix-1', vrfId: null }])
        .mockResolvedValueOnce([{ id: 'new-gw-ip-1' }]);

      await service.handleCron();

      expect(tx.$queryRaw).toHaveBeenCalled();
      expect(tx.gateway.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ prefixId: 'prefix-1', gatewayIpId: 'new-gw-ip-1', routingPriority: 100 }),
        }),
      );
      expect(tx.prefix.updateMany).not.toHaveBeenCalled();
    });

    it('does not create duplicate gateway on a second run with the same data', async () => {
      const { service, tx, hgetall } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
        ]),
      });
      tx.$queryRaw
        .mockResolvedValueOnce([{ id: 'prefix-1', vrfId: null }])
        .mockResolvedValueOnce([{ id: 'new-gw-ip-1' }]);

      await service.handleCron();

      const gwCreateCount = tx.gateway.create.mock.calls.length;

      hgetall.mockResolvedValueOnce({
        instance_id: 'spoke-1',
        brokkr_worker_version: '1.0.1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
        ]),
      });
      tx.$queryRaw.mockResolvedValueOnce([{ id: 'prefix-1', vrfId: null }]);

      await service.handleCron();

      expect(tx.gateway.create.mock.calls.length).toBe(gwCreateCount);
    });

    it('does not attempt gateway creation when no gateway field is present', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
        ]),
      });

      await service.handleCron();

      expect(tx.gateway.create).not.toHaveBeenCalled();
    });

    it('skips auto-derived gateway entirely when the prefix already has an operator-set gateway row', async () => {
      const { service, tx, logger } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
        ]),
      });
      tx.$queryRaw.mockResolvedValueOnce([{ id: 'prefix-1', vrfId: null }]);
      tx.gateway.findFirst.mockResolvedValueOnce({ id: 'operator-gw' });

      await service.handleCron();

      expect(tx.gateway.create).not.toHaveBeenCalled();
      expect(logger.log).not.toHaveBeenCalled();
    });

    it('creates the Gateway row from zctrl-derived gateway IP (the Gateway table is the only truth)', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
        ]),
      });
      tx.$queryRaw
        .mockResolvedValueOnce([{ id: 'prefix-1', vrfId: null }])
        .mockResolvedValueOnce([{ id: 'zctrl-gw-ip-1' }]);

      await service.handleCron();

      expect(tx.gateway.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ prefixId: 'prefix-1', gatewayIpId: 'zctrl-gw-ip-1', routingPriority: 100 }),
        }),
      );
      expect(tx.prefix.updateMany).not.toHaveBeenCalled();
    });

    it('creates separate Gateway rows for multiple NICs with different subnets and gateways', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
          { iface: 'eno2', mac: 'aa:bb:cc:dd:ee:02', subnet: '10.1.0.0/24', ip: '10.1.0.5', gateway: '10.1.0.1' },
        ]),
      });
      tx.$queryRaw
        .mockResolvedValueOnce([{ id: 'prefix-a', vrfId: null }])
        .mockResolvedValueOnce([{ id: 'gw-ip-a' }])
        .mockResolvedValueOnce([{ id: 'prefix-b', vrfId: null }])
        .mockResolvedValueOnce([{ id: 'gw-ip-b' }]);

      await service.handleCron();

      expect(tx.gateway.create).toHaveBeenCalledTimes(2);
      expect(tx.prefix.updateMany).not.toHaveBeenCalled();
    });

    it('skips gateway derivation when the gateway address is outside the reported subnet', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.1.0.1' },
        ]),
      });

      await service.handleCron();

      expect(tx.gateway.create).not.toHaveBeenCalled();
      expect(tx.prefix.updateMany).not.toHaveBeenCalled();
    });

    it('ignores routed presence entries when deriving gateways', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          {
            iface: 'eno1',
            mac: 'aa:bb:cc:dd:ee:01',
            subnet: '10.9.0.0/16',
            ip: '10.2.0.4',
            gateway: '10.9.0.1',
            routed: true,
          },
        ]),
      });

      await service.handleCron();

      expect(tx.gateway.create).not.toHaveBeenCalled();
      expect(tx.prefix.updateMany).not.toHaveBeenCalled();
    });

    it('skips prefixes that already have a gateway row', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
        ]),
      });
      tx.$queryRaw.mockResolvedValueOnce([{ id: 'prefix-1', vrfId: null }]);
      tx.gateway.findFirst.mockResolvedValueOnce({ id: 'operator-gw' });

      await service.handleCron();

      expect(tx.gateway.create).not.toHaveBeenCalled();
      expect(tx.prefix.updateMany).not.toHaveBeenCalled();
    });

    it('skips the gateway when no prefix covers the reported subnet', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
        ]),
      });
      tx.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

      await service.handleCron();

      expect(tx.gateway.create).not.toHaveBeenCalled();
      expect(tx.prefix.updateMany).not.toHaveBeenCalled();

      const prefixQuery = tx.$queryRaw.mock.calls[0][0] as Prisma.Sql;
      expect(prefixQuery.sql).toContain('prefix = ');
    });

    it('materializes the exact child prefix under a supernet and binds the gateway to it', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
        ]),
      });
      tx.$queryRaw
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'supernet-1', vrfId: 'vrf-9' }])
        .mockResolvedValueOnce([{ id: 'child-1', vrfId: 'vrf-9' }])
        .mockResolvedValueOnce([{ id: 'new-gw-ip' }]);

      await service.handleCron();

      const inserts = tx.$executeRaw.mock.calls.map((call) => (call[0] as Prisma.Sql).sql).join('\n');
      expect(inserts).toContain('INSERT INTO "Prefix"');
      expect(inserts).toContain('"parentId"');
      expect(inserts).toContain('IS NOT DISTINCT FROM s."vrfId"');
      expect(tx.gateway.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ prefixId: 'child-1', vrfId: 'vrf-9' }),
        }),
      );
      expect(tx.prefix.updateMany).not.toHaveBeenCalled();
    });

    it('skips a gateway whose subnet host is syntactically invalid rather than crashing on the ::cidr cast', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eth0', mac: 'aa:bb:cc:dd:ee:01', subnet: 'not-an-ip/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
        ]),
      });

      await service.handleCron();

      expect(tx.gateway.create).not.toHaveBeenCalled();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });

    it('skips a gateway whose subnet is a /32 host route', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eth0', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.1/32', ip: '10.0.0.1', gateway: '10.0.0.254' },
        ]),
      });

      await service.handleCron();

      expect(tx.gateway.create).not.toHaveBeenCalled();
    });

    it('skips gateway from an interface with an unsafe name', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
          { iface: 'evil;rm', mac: 'aa:bb:cc:dd:ee:66', subnet: '10.1.0.0/24', ip: '10.1.0.5', gateway: '10.1.0.1' },
        ]),
      });
      tx.$queryRaw
        .mockResolvedValueOnce([{ id: 'prefix-1', vrfId: null }])
        .mockResolvedValueOnce([{ id: 'new-gw-ip' }]);

      await service.handleCron();

      expect(tx.gateway.create).toHaveBeenCalledTimes(1);
      expect(tx.gateway.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ prefixId: 'prefix-1' }),
        }),
      );
    });

    it('binds the gateway only to the exact-cidr prefix', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
        ]),
      });
      tx.$queryRaw
        .mockResolvedValueOnce([{ id: 'specific-24', vrfId: null }])
        .mockResolvedValueOnce([{ id: 'new-gw-ip' }]);

      await service.handleCron();

      const prefixQuery = tx.$queryRaw.mock.calls[0][0] as Prisma.Sql;
      expect(prefixQuery.sql).toContain('prefix = ');
      expect(prefixQuery.sql).not.toContain('>>=');
    });

    it('acquires an org+vrf-scoped advisory lock before gateway upserts', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
        ]),
      });
      tx.$queryRaw
        .mockResolvedValueOnce([{ id: 'prefix-1', vrfId: null }])
        .mockResolvedValueOnce([{ id: 'new-gw-ip' }]);

      await service.handleCron();

      const lockCalls = tx.$executeRaw.mock.calls.filter((call: unknown[]) => {
        const sql = call[0] as Prisma.Sql;
        return (
          sql.sql.includes('pg_advisory_xact_lock') &&
          (sql.values as string[]).some((v) => String(v).includes('ipam:gateway:'))
        );
      });
      expect(lockCalls).toHaveLength(1);
    });

    it('reuses any existing IpAddress row via atomic insert fallback to avoid duplicates', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
        ]),
      });
      tx.$queryRaw
        .mockResolvedValueOnce([{ id: 'prefix-1', vrfId: null }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'existing-ip' }]);

      await service.handleCron();

      expect(tx.gateway.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ gatewayIpId: 'existing-ip' }) }),
      );
    });

    it('scopes gateway ip lookup to prefix vrf so same ip in a different vrf is not reused', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
        ]),
      });
      tx.$queryRaw
        .mockResolvedValueOnce([{ id: 'prefix-1', vrfId: 'vrf-zone-a' }])
        .mockResolvedValueOnce([{ id: 'new-gw-ip' }]);

      await service.handleCron();

      const insertSql = firstSqlArg(tx.$queryRaw.mock.calls[1]);
      expect(insertSql.sql).toContain('IS NOT DISTINCT FROM');
      expect(insertSql.values).toContain('vrf-zone-a');

      expect(tx.gateway.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ vrfId: 'vrf-zone-a' }),
        }),
      );
    });

    it('creates gateway ip with null vrf when prefix has no vrf', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5', gateway: '10.0.0.1' },
        ]),
      });
      tx.$queryRaw
        .mockResolvedValueOnce([{ id: 'prefix-1', vrfId: null }])
        .mockResolvedValueOnce([{ id: 'new-gw-ip' }]);

      await service.handleCron();

      const insertSql = firstSqlArg(tx.$queryRaw.mock.calls[1]);
      expect(insertSql.values).toContain(null);
    });

    it('does not delete or expire gateways during normal reconcile (gateways are infrastructure)', async () => {
      const { service, tx } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([
          { iface: 'eno1', mac: 'aa:bb:cc:dd:ee:01', subnet: '10.0.0.0/24', ip: '10.0.0.5' },
        ]),
      });

      await service.handleCron();

      expect(tx.gateway.create).not.toHaveBeenCalled();
      expect(tx.gateway.findFirst).not.toHaveBeenCalled();
    });

    const gatewayLive = { ...bridge100Live, gateway: '192.168.200.1' };
    const gatewayLockOrder = (tx: ReturnType<typeof buildService>['tx']) => {
      const idx = tx.$executeRaw.mock.calls.findIndex((call) =>
        call[0].values.some((value: unknown) => String(value).includes('ipam:gateway:')),
      );
      expect(idx).not.toBe(-1);
      return tx.$executeRaw.mock.invocationCallOrder[idx];
    };

    it('re-points a prefix and its gateway row from a soft-deleted address to the live duplicate, once', async () => {
      const { service, tx, hgetall, logger } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([gatewayLive]),
      });
      tx.$queryRaw.mockResolvedValueOnce([{ id: 'prefix-1', vrfId: null }]).mockResolvedValueOnce([{ id: 'ip-live' }]);
      tx.ipAddress.findMany.mockResolvedValueOnce([{ id: 'ip-dead', address: '192.168.200.1/24' }]);

      await service.handleCron();

      expect(tx.ipAddress.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { deletedAt: { not: null }, OR: [{ gateways: { some: { prefixId: 'prefix-1' } } }] },
        }),
      );
      expect(tx.prefix.updateMany).not.toHaveBeenCalled();
      expect(tx.gateway.updateMany).toHaveBeenCalledWith({
        where: { prefixId: 'prefix-1', gatewayIpId: 'ip-dead' },
        data: { gatewayIpId: 'ip-live' },
      });
      expect(gatewayLockOrder(tx)).toBeLessThan(tx.gateway.updateMany.mock.invocationCallOrder[0]);
      expect(tx.gateway.create).not.toHaveBeenCalled();
      expect(tx.ipAddress.updateMany).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('prefix-1'));

      hgetall.mockResolvedValueOnce({
        instance_id: 'spoke-1',
        brokkr_worker_version: '1.0.1',
        interfaces_json: ifaceJson([gatewayLive]),
      });
      tx.$queryRaw.mockResolvedValueOnce([{ id: 'prefix-1', vrfId: null }]);

      await service.handleCron();

      expect(tx.prefix.updateMany).not.toHaveBeenCalled();
      expect(tx.gateway.updateMany).toHaveBeenCalledTimes(1);
    });

    it('folds the live twin into the gateway row on the dead address in the same vrf instead of colliding', async () => {
      const { service, tx } = buildService({ instance_id: 'spoke-1', interfaces_json: ifaceJson([gatewayLive]) });
      tx.$queryRaw
        .mockResolvedValueOnce([{ id: 'prefix-1', gatewayIpId: 'ip-dead', vrfId: null }])
        .mockResolvedValueOnce([{ id: 'ip-live' }]);
      tx.ipAddress.findMany.mockResolvedValueOnce([{ id: 'ip-dead', address: '192.168.200.1/24' }]);
      tx.gateway.findMany.mockResolvedValueOnce([{ id: 'gw-live', vrfId: null, routingPriority: null }]);
      tx.gateway.findFirst.mockResolvedValueOnce({ id: 'gw-dead', routingPriority: 100 });

      await service.handleCron();

      expect(tx.gateway.findFirst).toHaveBeenCalledWith({
        where: { prefixId: 'prefix-1', gatewayIpId: 'ip-dead', vrfId: null },
        select: { id: true, routingPriority: true },
      });
      expect(tx.gateway.delete).toHaveBeenCalledWith({ where: { id: 'gw-live' } });
      expect(tx.gateway.delete).not.toHaveBeenCalledWith({ where: { id: 'gw-dead' } });
      expect(tx.gateway.update).toHaveBeenCalledWith({ where: { id: 'gw-dead' }, data: { routingPriority: null } });
      expect(tx.gateway.updateMany).toHaveBeenCalledWith({
        where: { prefixId: 'prefix-1', gatewayIpId: 'ip-dead' },
        data: { gatewayIpId: 'ip-live' },
      });
      expect(tx.gateway.delete.mock.invocationCallOrder[0]).toBeLessThan(
        tx.gateway.updateMany.mock.invocationCallOrder[0],
      );
    });

    it('leaves a live twin in another vrf alone and only re-points', async () => {
      const { service, tx } = buildService({ instance_id: 'spoke-1', interfaces_json: ifaceJson([gatewayLive]) });
      tx.$queryRaw
        .mockResolvedValueOnce([{ id: 'prefix-1', gatewayIpId: 'ip-dead', vrfId: null }])
        .mockResolvedValueOnce([{ id: 'ip-live' }]);
      tx.ipAddress.findMany.mockResolvedValueOnce([{ id: 'ip-dead', address: '192.168.200.1/24' }]);
      tx.gateway.findMany.mockResolvedValueOnce([{ id: 'gw-live', vrfId: 'vrf-other', routingPriority: 100 }]);
      tx.gateway.findFirst.mockResolvedValueOnce(null);

      await service.handleCron();

      expect(tx.gateway.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { prefixId: 'prefix-1', gatewayIpId: 'ip-dead', vrfId: 'vrf-other' } }),
      );
      expect(tx.gateway.delete).not.toHaveBeenCalled();
      expect(tx.gateway.update).not.toHaveBeenCalled();
      expect(tx.gateway.updateMany).toHaveBeenCalledWith({
        where: { prefixId: 'prefix-1', gatewayIpId: 'ip-dead' },
        data: { gatewayIpId: 'ip-live' },
      });
    });

    it('restores a soft-deleted gateway address when no live duplicate exists', async () => {
      const { service, tx } = buildService({ instance_id: 'spoke-1', interfaces_json: ifaceJson([gatewayLive]) });
      tx.$queryRaw.mockResolvedValueOnce([{ id: 'prefix-1', vrfId: null }]).mockResolvedValueOnce([]);
      tx.ipAddress.findMany.mockResolvedValueOnce([{ id: 'ip-dead', address: '192.168.200.1' }]);

      await service.handleCron();

      expect(tx.ipAddress.updateMany).toHaveBeenCalledWith({
        where: { id: 'ip-dead' },
        data: { deletedAt: null, interfaceId: null },
      });
      expect(gatewayLockOrder(tx)).toBeLessThan(tx.ipAddress.updateMany.mock.invocationCallOrder[0]);
      expect(tx.prefix.updateMany).not.toHaveBeenCalled();
      expect(tx.gateway.updateMany).not.toHaveBeenCalled();
      expect(tx.gateway.create).not.toHaveBeenCalled();
    });

    it('does not re-point at a live duplicate that sits in another vrf', async () => {
      const { service, tx } = buildService({ instance_id: 'spoke-1', interfaces_json: ifaceJson([gatewayLive]) });
      tx.$queryRaw.mockResolvedValueOnce([{ id: 'prefix-1', vrfId: 'vrf-a' }]).mockResolvedValueOnce([]);
      tx.ipAddress.findMany.mockResolvedValueOnce([{ id: 'ip-dead', address: '192.168.200.1/24' }]);

      await service.handleCron();

      const liveLookup = tx.$queryRaw.mock.calls[1][0];
      expect(liveLookup.sql).toContain('host(address) = host(');
      expect(liveLookup.sql).toContain('"vrfId" IS NOT DISTINCT FROM');
      expect(liveLookup.values).toContain('vrf-a');
      expect(tx.prefix.updateMany).not.toHaveBeenCalled();
      expect(tx.gateway.updateMany).not.toHaveBeenCalled();
      expect(tx.ipAddress.updateMany).toHaveBeenCalledWith({
        where: { id: 'ip-dead' },
        data: { deletedAt: null, interfaceId: null },
      });
    });

    it('re-points a dangling vrrpVipId at the live duplicate in one tick', async () => {
      const { service, tx, hgetall } = buildService({
        instance_id: 'spoke-1',
        interfaces_json: ifaceJson([gatewayLive]),
      });
      tx.$queryRaw
        .mockResolvedValueOnce([{ id: 'prefix-1', vrrpVipId: 'ip-vip-dead', vrfId: null }])
        .mockResolvedValueOnce([{ id: 'ip-vip-live' }]);
      tx.ipAddress.findMany.mockResolvedValueOnce([{ id: 'ip-vip-dead', address: '192.168.200.250/24' }]);

      await service.handleCron();

      expect(tx.ipAddress.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ OR: expect.arrayContaining([{ id: 'ip-vip-dead' }]) }),
        }),
      );
      expect(tx.prefix.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.prefix.updateMany).toHaveBeenCalledWith({
        where: { id: 'prefix-1', vrrpVipId: 'ip-vip-dead' },
        data: { vrrpVipId: 'ip-vip-live' },
      });
      expect(gatewayLockOrder(tx)).toBeLessThan(tx.prefix.updateMany.mock.invocationCallOrder[0]);
      expect(tx.ipAddress.updateMany).not.toHaveBeenCalled();
      expect(tx.gateway.create).not.toHaveBeenCalled();

      hgetall.mockResolvedValueOnce({
        instance_id: 'spoke-1',
        brokkr_worker_version: '1.0.1',
        interfaces_json: ifaceJson([gatewayLive]),
      });
      tx.$queryRaw.mockResolvedValueOnce([{ id: 'prefix-1', vrrpVipId: null, vrfId: null }]);

      await service.handleCron();

      expect(tx.prefix.updateMany).toHaveBeenCalledTimes(1);
    });
  });

  describe('zone controller hostname resolution', () => {
    const DEVICE_A = 'f3a1c9d2-5b6e-4a7f-8c90-1d2e3f4b3c4d';
    const HOSTNAME = 'bridge-9d79a-b3c4d';
    const liveZctrl = { supplierId: ORG, zoneId: ZONE, role: DeviceRole.Bridge, deletedAt: null };
    const operatorRow = { id: DEVICE_A, name: 'lab-demo-bridge-host' };
    const interfaces = ifaceJson([eno1Live]);

    const promoteWhere = { id: DEVICE_A, status: DeviceStatus.PLANNED, deletedAt: null };
    const promoteData = { status: DeviceStatus.ACTIVE };
    // Stands in for the database: the status-pinned promotion only matches a device that is PLANNED.
    const updateManyFor = (status: DeviceStatus) =>
      vi.fn(({ where }: { where: { status?: DeviceStatus } }) =>
        Promise.resolve({ count: where.status === undefined || where.status === status ? 1 : 0 }),
      );

    const warnings = (logger: LoggerService) => (logger.warn as ReturnType<typeof vi.fn>).mock.calls.map(String);

    it.each([
      ['bare', HOSTNAME],
      ['with a domain suffix', `${HOSTNAME}.example.test`],
      ['in upper case', `${HOSTNAME.toUpperCase()}.EXAMPLE.TEST`],
    ])('attaches presence %s to the operator device, renames it and promotes it', async (_label, instanceId) => {
      const { service, upsert, device, tx, recordBestEffort } = buildService(
        { instance_id: instanceId, interfaces_json: interfaces },
        [{ id: ZONE, organizationId: ORG }],
        [],
        { findMany: vi.fn().mockResolvedValue([operatorRow]) },
      );

      await service.handleCron();

      expect(device.findMany).toHaveBeenCalledWith({
        where: { ...liveZctrl, id: { endsWith: 'b3c4d' } },
        select: { id: true, name: true },
        take: 2,
      });
      expect(device.updateMany).toHaveBeenCalledTimes(2);
      expect(device.updateMany).toHaveBeenNthCalledWith(1, {
        where: { id: DEVICE_A, ...liveZctrl, name: 'lab-demo-bridge-host' },
        data: { name: instanceId },
      });
      expect(device.updateMany).toHaveBeenNthCalledWith(2, { where: promoteWhere, data: promoteData });
      expect(recordBestEffort).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: ORG,
          actionKey: 'bridge-device.promoted',
          targetId: DEVICE_A,
          metadata: expect.objectContaining({ from: DeviceStatus.PLANNED, to: DeviceStatus.ACTIVE }),
        }),
      );
      // one upsert, keyed by the operator device: no second row for the same zone controller
      expect(upsert).toHaveBeenCalledTimes(1);
      expect(upsert.mock.calls[0][0].where).toEqual({ id: DEVICE_A });
      expect(upsert.mock.calls[0][0].create).toMatchObject({ id: DEVICE_A, name: instanceId });
      expect(tx.interface.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { deviceId: DEVICE_A, deletedAt: null } }),
      );
      expect(tx.interface.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ deviceId: DEVICE_A }) }),
      );
    });

    it('keeps attaching to the same device on later ticks without another rename', async () => {
      const findMany = vi.fn().mockResolvedValue([operatorRow]);
      const { service, upsert, device, hgetall } = buildService({ instance_id: HOSTNAME }, undefined, [], {
        findMany,
      });

      await service.handleCron();
      hgetall.mockResolvedValueOnce({ instance_id: HOSTNAME, brokkr_worker_version: '2.0.0' });
      await service.handleCron();

      // the rename and the promotion run once, on the first attach
      expect(device.updateMany).toHaveBeenCalledTimes(2);
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(upsert).toHaveBeenCalledTimes(2);
      expect(upsert.mock.calls.map((call) => call[0].where.id)).toEqual([DEVICE_A, DEVICE_A]);
    });

    it('finds the renamed device by name after a restart and does not rename it again', async () => {
      const instanceId = `${HOSTNAME}.example.test`;
      const { service, upsert, device } = buildService({ instance_id: instanceId }, undefined, [], {
        findMany: vi.fn().mockResolvedValue([{ id: DEVICE_A, name: instanceId }]),
        updateMany: updateManyFor(DeviceStatus.ACTIVE),
      });

      await service.handleCron();

      expect(device.updateMany).toHaveBeenCalledTimes(1);
      expect(device.updateMany).toHaveBeenCalledWith({ where: promoteWhere, data: promoteData });
      expect(device.findFirst).not.toHaveBeenCalled();
      expect(upsert.mock.calls[0][0].where).toEqual({ id: DEVICE_A });
    });

    it('attaches to the device when another replica already renamed it, without a second rename', async () => {
      const findMany = vi.fn().mockResolvedValue([operatorRow]);
      const { service, upsert, device, hgetall } = buildService({ instance_id: HOSTNAME }, undefined, [], {
        findMany,
        findFirst: vi.fn().mockResolvedValue({ id: DEVICE_A }),
      });

      await service.handleCron();
      hgetall.mockResolvedValueOnce({ instance_id: HOSTNAME, brokkr_worker_version: '2.0.0' });
      await service.handleCron();

      expect(device.updateMany).toHaveBeenCalledTimes(1);
      expect(device.updateMany).toHaveBeenCalledWith({ where: promoteWhere, data: promoteData });
      expect(upsert.mock.calls.map((call) => call[0].where.id)).toEqual([DEVICE_A, DEVICE_A]);
      expect(findMany).toHaveBeenCalledTimes(1);
    });

    it('promotes a PLANNED device that already holds the name', async () => {
      const { service, device, recordBestEffort } = buildService({ instance_id: HOSTNAME }, undefined, [], {
        findMany: vi.fn().mockResolvedValue([{ id: DEVICE_A, name: HOSTNAME }]),
        updateMany: updateManyFor(DeviceStatus.PLANNED),
      });

      await service.handleCron();

      expect(device.updateMany).toHaveBeenCalledTimes(1);
      expect(device.updateMany).toHaveBeenCalledWith({ where: promoteWhere, data: promoteData });
      expect(recordBestEffort).toHaveBeenCalledTimes(1);
    });

    it.each([DeviceStatus.MAINTENANCE, DeviceStatus.STAGED])(
      'renames a %s device and attaches to it but never changes its status',
      async (status) => {
        const { service, upsert, device, recordBestEffort } = buildService({ instance_id: HOSTNAME }, undefined, [], {
          findMany: vi.fn().mockResolvedValue([operatorRow]),
          updateMany: updateManyFor(status),
        });

        await service.handleCron();

        expect(device.updateMany).toHaveBeenNthCalledWith(1, {
          where: { id: DEVICE_A, ...liveZctrl, name: 'lab-demo-bridge-host' },
          data: { name: HOSTNAME },
        });
        // pinned to PLANNED, so this matches nothing for any other status
        expect(device.updateMany).toHaveBeenNthCalledWith(2, { where: promoteWhere, data: promoteData });
        expect(recordBestEffort).not.toHaveBeenCalled();
        expect(upsert.mock.calls[0][0].where).toEqual({ id: DEVICE_A });
        // the upsert update branch must not carry a status either
        expect(upsert.mock.calls[0][0].update).not.toHaveProperty('status');
      },
    );

    describe('interface sync on an operator device', () => {
      // rows the operator built in the UI that presence never reports: netplan renders from them
      const operatorIfaces = [
        dbIface({
          id: 'if-bond',
          name: 'bond0',
          type: InterfaceType.BOND,
          ipAddresses: [{ id: 'ip-bond', address: '10.1.0.1/24', _count: noRefs }],
        }),
        dbIface({
          id: 'if-vlan',
          name: 'eno1.100',
          type: InterfaceType.VIRTUAL,
          ipAddresses: [{ id: 'ip-vlan', address: '10.100.0.1/24', _count: noRefs }],
        }),
        dbIface({
          id: 'if-v6',
          name: 'eno3',
          macAddress: 'aa:bb:cc:dd:ee:03',
          ipAddresses: [{ id: 'ip-v6', address: 'fd00::5/64', _count: noRefs }],
        }),
        eno1Db,
      ];
      const eno1Moved = { ...eno1Live, ip: '10.0.0.6' };

      const tickTwice = async (
        instanceId: string,
        deviceMocks: Record<string, unknown> = {
          findMany: vi.fn().mockResolvedValue(instanceId === HOSTNAME ? [operatorRow] : []),
        },
      ) => {
        const built = buildService(
          { instance_id: instanceId, interfaces_json: ifaceJson([eno1Live]) },
          undefined,
          operatorIfaces,
          deviceMocks,
        );
        await built.service.handleCron();
        // a changed signature forces the second sync; an unchanged one would be cached away
        built.hgetall.mockResolvedValueOnce({ instance_id: instanceId, interfaces_json: ifaceJson([eno1Moved]) });
        await built.service.handleCron();
        return built;
      };

      // every resolve shape that attaches presence to the operator device
      const attachShapes: Array<[string, Record<string, unknown>]> = [
        ['first rename', { findMany: vi.fn().mockResolvedValue([operatorRow]) }],
        ['already renamed (api restart)', { findMany: vi.fn().mockResolvedValue([{ id: DEVICE_A, name: HOSTNAME }]) }],
        [
          'renamed by another replica',
          {
            findMany: vi.fn().mockResolvedValue([operatorRow]),
            findFirst: vi.fn().mockResolvedValue({ id: DEVICE_A }),
          },
        ],
      ];

      it.each(attachShapes)(
        'adds and updates live NICs but never soft-deletes, renames or retires the rest: %s',
        async (_label, deviceMocks) => {
          const { tx, upsert } = await tickTwice(HOSTNAME, deviceMocks);

          expect(upsert.mock.calls.every((call) => call[0].where.id === DEVICE_A)).toBe(true);
          expect(upsert).toHaveBeenCalledTimes(2);
          const teardowns = tx.interface.update.mock.calls.filter((call) => call[0].data.deletedAt !== undefined);
          expect(teardowns).toEqual([]);
          expect(tx.interface.update).not.toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ name: expect.anything() }) }),
          );
          expect(tx.ipAddress.updateMany).not.toHaveBeenCalled();
          // the live NIC is still reconciled, including its new address
          expect(ensureIpAddress).toHaveBeenCalledWith(
            tx,
            expect.objectContaining({ address: '10.0.0.6/24', interfaceId: 'if-1', deviceId: DEVICE_A }),
          );
        },
      );

      it('creates a live NIC the device does not have yet', async () => {
        const { service, tx } = buildService(
          { instance_id: HOSTNAME, interfaces_json: ifaceJson([eno1Live, eth9Live]) },
          undefined,
          operatorIfaces,
          { findMany: vi.fn().mockResolvedValue([operatorRow]) },
        );

        await service.handleCron();

        expect(tx.interface.create).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ deviceId: DEVICE_A, name: 'eth9' }) }),
        );
      });

      it('still tears the same rows down on a presence-created device', async () => {
        const { tx } = await tickTwice('spoke-1');

        expect(tx.interface.update).toHaveBeenCalledWith({
          where: { id: 'if-bond' },
          data: { enabled: false, deletedAt: expect.any(Date) },
        });
      });
    });

    it('is write-on-change: an unchanged presence hash skips the lookup and the upsert', async () => {
      const findMany = vi.fn().mockResolvedValue([operatorRow]);
      const { service, upsert } = buildService({ instance_id: HOSTNAME }, undefined, [], { findMany });

      await service.handleCron();
      await service.handleCron();
      await service.handleCron();

      expect(findMany).toHaveBeenCalledTimes(1);
      expect(upsert).toHaveBeenCalledTimes(1);
    });

    describe('falls back to a presence-created row', () => {
      // an unstable tick must not touch the presence row, the interface sync or telemetry
      const expectNoWrites = (...writers: unknown[]) => {
        for (const writer of writers) expect(writer).not.toHaveBeenCalled();
      };

      const expectPresenceRow = (upsert: ReturnType<typeof vi.fn>, instanceId: string) => {
        const arg = upsert.mock.calls[0][0];
        expect(arg.where.id).not.toBe(DEVICE_A);
        expect(arg.create).toMatchObject({ id: arg.where.id, name: instanceId, status: DeviceStatus.ACTIVE });
      };

      it('on a zone suffix mismatch, without querying devices', async () => {
        const instanceId = 'bridge-00000-b3c4d';
        const { service, upsert, device } = buildService({ instance_id: instanceId });

        await service.handleCron();

        expect(device.findMany).not.toHaveBeenCalled();
        expectPresenceRow(upsert, instanceId);
      });

      it('when no live zone controller in the zone ends with the device suffix', async () => {
        const { service, upsert, device } = buildService({ instance_id: HOSTNAME });

        await service.handleCron();

        expect(device.updateMany).not.toHaveBeenCalled();
        expectPresenceRow(upsert, HOSTNAME);
      });

      it('with a warning when two live zone controllers match the device suffix', async () => {
        const { service, upsert, device, logger } = buildService({ instance_id: HOSTNAME }, undefined, [], {
          findMany: vi.fn().mockResolvedValue([operatorRow, { id: 'aaaaaaaa-0000-4000-8000-0000000b3c4d', name: 'x' }]),
        });

        await service.handleCron();

        expect(device.updateMany).not.toHaveBeenCalled();
        expect(warnings(logger).join('\n')).toContain('more than one live zone controller');
        expectPresenceRow(upsert, HOSTNAME);
      });

      it('when another live device already holds the hostname, without renaming', async () => {
        const { service, upsert, device, logger } = buildService({ instance_id: HOSTNAME }, undefined, [], {
          findMany: vi.fn().mockResolvedValue([operatorRow]),
          findFirst: vi.fn().mockResolvedValue({ id: 'existing-holder' }),
        });

        await service.handleCron();

        expect(device.findFirst).toHaveBeenCalledWith({
          where: { supplierId: ORG, zoneId: ZONE, name: HOSTNAME, deletedAt: null },
          select: { id: true },
        });
        expect(device.updateMany).not.toHaveBeenCalled();
        expect(warnings(logger).join('\n')).toContain('already holds the name');
        expectPresenceRow(upsert, HOSTNAME);
      });

      it('with a warning and no writes when the rename loses a race on the live-name unique index', async () => {
        const conflict = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
        });
        const { service, upsert, logger, $transaction, $executeRaw, markDirty } = buildService(
          { instance_id: HOSTNAME, interfaces_json: interfaces },
          undefined,
          [],
          { findMany: vi.fn().mockResolvedValue([operatorRow]), updateMany: vi.fn().mockRejectedValue(conflict) },
        );

        await service.handleCron();

        expect(warnings(logger).join('\n')).toContain('could not take the name');
        expectNoWrites(upsert, $transaction, $executeRaw, markDirty);
      });

      it('writes nothing on a conflict tick and resolves again on the next instead of caching', async () => {
        const findMany = vi.fn().mockResolvedValue([operatorRow]);
        const updateMany = vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });
        const { service, upsert, hgetall, $transaction, $executeRaw, markDirty } = buildService(
          { instance_id: HOSTNAME, interfaces_json: interfaces },
          undefined,
          [],
          { findMany, updateMany },
        );

        await service.handleCron();
        expectNoWrites(upsert, $transaction, $executeRaw, markDirty);

        hgetall.mockResolvedValueOnce({ instance_id: HOSTNAME, interfaces_json: interfaces });
        await service.handleCron();

        expect(findMany).toHaveBeenCalledTimes(2);
        expect(upsert).toHaveBeenCalledTimes(1);
        expect(upsert.mock.calls[0][0].where.id).toBe(DEVICE_A);
      });

      it.each(['spoke', 'spoke-1', 'bridge-496-218-125-742', `bridge-9d79a-b3c4d-extra`])(
        'for the legacy instance id %s, without querying devices',
        async (instanceId) => {
          const { service, upsert, device } = buildService({ instance_id: instanceId });

          await service.handleCron();

          expect(device.findMany).not.toHaveBeenCalled();
          expectPresenceRow(upsert, instanceId);
        },
      );
    });
  });
});
