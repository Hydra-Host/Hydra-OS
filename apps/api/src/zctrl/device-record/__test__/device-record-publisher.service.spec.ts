import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { DeviceRole, JobType, ServerLifecycleStatus, TagObjectType } from '@repo/database';
import { ConfigAtomWriter, deviceLookup, type DeviceLookupKind } from 'src/common/redis';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { z } from 'zod';
import {
  OPEN_BOOT_INTENT_LIFECYCLE_JOB_WHERE,
  OPEN_COMMISSION_JOB_WHERE,
  OPEN_QUALIFY_RUN_DEVICE_WHERE,
} from '../boot-intent';
import { DeviceRecordPublisher, TTL_PLACEHOLDER_DEVICE_RECORD_SECONDS } from '../device-record-publisher.service';
import { DeviceRecordSchema } from '../device-record.schema';
import { IdentifierOwnershipService } from '../identifier-ownership.service';
import { LiveOsReader } from '../live-os.reader';
import { placeholderIdFromBundle } from '../placeholder-id';

const DEVICE_UUID = '550e8400-e29b-41d4-a716-446655440000';
const ZONE_ID = '550e8400-e29b-41d4-a716-446655440042';

function makeDeviceRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: DEVICE_UUID,
    status: 'ACTIVE',
    role: DeviceRole.Server,
    lastJobId: 'job-1',
    ipmiBootDeviceOverride: null,
    netplanOverride: null,
    server: { netplanOverride: null },
    jobs: [],
    lifecycleJobs: [],
    zoneId: ZONE_ID,
    zone: null,
    serial: 'SN-100',
    systemUuid: '550e8400-e29b-41d4-a716-446655440aaa',
    chassisSerial: null,
    baseboardSerial: null,
    deviceModel: { slug: 'dell-r740', liveKernelParams: [], model: 'PowerEdge R740', manufacturer: { name: 'Dell' } },
    solConfig: { optimalPort: 'ttyS1' },
    interfaces: [
      { macAddress: 'aa:bb:cc:dd:ee:ff', mgmtOnly: false, ipAddresses: [{ address: '192.168.200.10/24' }] },
      { macAddress: '11:22:33:44:55:66', mgmtOnly: true, ipAddresses: [{ address: '192.168.105.10' }] },
    ],
    ...overrides,
  };
}

type MutatorResult = {
  value: string[];
  extraOps: Array<{ op: 'set' | 'del'; key: string; value?: string; ttl?: number }>;
};

interface AtomWriterMock {
  writeAtomJson: Mock;
  watchAndExecMulti: Mock;
  writeMulti: Mock;
  readJson: Mock;
  readAtom: Mock;
  deleteKeysIfValue: Mock;
  readStrings: Mock;
}

const OWNED_ATOM_KEYS = [
  `device:${DEVICE_UUID}:device_record`,
  `device:${DEVICE_UUID}:telemetry`,
  `device:${DEVICE_UUID}:pointers`,
  `device:${DEVICE_UUID}:config:netplan:live`,
  `device:${DEVICE_UUID}:config:netplan:deploy`,
  `device:${DEVICE_UUID}:secrets:bmc:user`,
  `device:${DEVICE_UUID}:secrets:bmc:key`,
  `device:${DEVICE_UUID}:secrets:bmc:token`,
  `device:${DEVICE_UUID}:secrets:bmc:cert`,
  `device:${DEVICE_UUID}:secrets:console:user`,
  `device:${DEVICE_UUID}:secrets:console:key`,
  `device:${DEVICE_UUID}:secrets:console:token`,
  `device:${DEVICE_UUID}:secrets:console:cert`,
  `device:${DEVICE_UUID}:secrets:snmp:snmp_v3`,
  `device:${DEVICE_UUID}:secrets:snmp:snmp_v2c`,
];

function teardownRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: DEVICE_UUID,
    zoneId: ZONE_ID,
    serial: 'SN-100',
    systemUuid: null,
    chassisSerial: null,
    baseboardSerial: null,
    interfaces: [{ macAddress: 'aa:bb:cc:dd:ee:ff', mgmtOnly: false }],
    ...overrides,
  };
}

describe('DeviceRecordPublisher', () => {
  let publisher: DeviceRecordPublisher;
  let atomWriter: AtomWriterMock;
  let prisma: {
    device: { findUnique: Mock; findMany: Mock };
    zone: { findUnique: Mock };
    deployment: { findFirst: Mock };
    tagAssignment: { findMany: Mock };
  };
  let lastMutatorResult: MutatorResult | null;
  let logger: { log: Mock; warn: Mock };
  let ownership: { decide: Mock };

  beforeEach(async () => {
    vi.stubEnv('LOCAL_SIMULATION_ENABLED', '');
    lastMutatorResult = null;
    atomWriter = {
      writeAtomJson: vi.fn().mockResolvedValue({ written: true }),
      writeMulti: vi.fn().mockResolvedValue(undefined),
      readJson: vi.fn().mockResolvedValue(null),
      readAtom: vi.fn().mockResolvedValue(null),
      deleteKeysIfValue: vi.fn().mockResolvedValue(0),
      readStrings: vi.fn().mockImplementation(async (_zone: string, keys: string[]) => keys.map(() => null)),
      watchAndExecMulti: vi
        .fn()
        .mockImplementation(
          async (
            _zone: string,
            _key: string,
            _schema: z.ZodSchema<unknown>,
            mutator: (current: string[] | null) => MutatorResult,
          ) => {
            lastMutatorResult = mutator(null);
            return { updated: true, attempts: 1 };
          },
        ),
    };
    ownership = {
      decide: vi
        .fn()
        .mockImplementation(async (_zone: string, _id: string, keys: string[]) => ({
          mode: 'observe',
          writableKeys: keys,
          conflicts: [],
        })),
    };
    prisma = {
      device: { findUnique: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
      zone: { findUnique: vi.fn().mockResolvedValue(null) },
      deployment: { findFirst: vi.fn().mockResolvedValue(null) },
      tagAssignment: { findMany: vi.fn().mockResolvedValue([]) },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DeviceRecordPublisher,
        { provide: PrismaClient, useValue: prisma },
        { provide: ConfigAtomWriter, useValue: atomWriter },
        { provide: IdentifierOwnershipService, useValue: ownership },
        { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue(undefined) } },
        {
          provide: LiveOsReader,
          useValue: {
            forDevice: vi.fn().mockResolvedValue({ slug: 'brokkr-live-light', source: 'zone' }),
            forZone: vi.fn().mockResolvedValue({ slug: 'brokkr-live', source: 'platform' }),
          },
        },
        {
          provide: `LoggerService${DeviceRecordPublisher.name}`,
          useValue: {
            log: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            verbose: vi.fn(),
            setContext: vi.fn().mockReturnThis(),
          },
        },
      ],
    }).compile();

    publisher = module.get(DeviceRecordPublisher);
    logger = module.get(`LoggerService${DeviceRecordPublisher.name}`);
  });

  afterEach(() => vi.restoreAllMocks());

  describe('writeForDevice', () => {
    it('reads the device once and publishes the record + pointers', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());

      await publisher.writeForDevice(DEVICE_UUID, { requestId: 'req-1' });

      expect(prisma.device.findUnique).toHaveBeenCalledTimes(1);
      expect(atomWriter.writeAtomJson).toHaveBeenCalledTimes(1);
      expect(atomWriter.watchAndExecMulti).toHaveBeenCalledTimes(1);
    });

    it('selects the open commission and lifecycle jobs with the shared predicates', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());

      await publisher.writeForDevice(DEVICE_UUID);

      const { select } = prisma.device.findUnique.mock.calls[0][0];
      expect(select.jobs.where).toEqual(OPEN_COMMISSION_JOB_WHERE);
      expect(select.lifecycleJobs.where).toEqual(OPEN_BOOT_INTENT_LIFECYCLE_JOB_WHERE);
    });

    it('skips publishing for an infrastructure role outside the allow-list (e.g. Switch)', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow({ role: DeviceRole.Switch }));

      await publisher.writeForDevice(DEVICE_UUID);

      expect(atomWriter.writeAtomJson).not.toHaveBeenCalled();
      expect(atomWriter.watchAndExecMulti).not.toHaveBeenCalled();
    });

    it('publishes a role=null commissioning device (no opt-in needed) with no netplan', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow({ role: null }));

      const result = await publisher.writeForDevice(DEVICE_UUID);

      expect(result.written).toBe(true);
      expect(atomWriter.writeAtomJson).toHaveBeenCalledTimes(1);
      expect(atomWriter.writeAtomJson.mock.calls[0][2].netplan).toBeNull();
    });

    it('still skips a non-null infra role outside the allow-list (the role=null relaxation is commissioning-only)', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow({ role: DeviceRole.Switch }));

      const result = await publisher.writeForDevice(DEVICE_UUID);

      expect(result).toEqual({ written: false, reason: 'role-not-published' });
      expect(atomWriter.writeAtomJson).not.toHaveBeenCalled();
      expect(atomWriter.watchAndExecMulti).not.toHaveBeenCalled();
    });

    it('publishes for the allow-listed Server role', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow({ role: DeviceRole.Server }));

      await publisher.writeForDevice(DEVICE_UUID);

      expect(atomWriter.writeAtomJson).toHaveBeenCalledTimes(1);
    });

    describe('record netplan', () => {
      const publishedNetplan = async (row: Record<string, unknown>) => {
        prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow(row));
        await publisher.writeForDevice(DEVICE_UUID);
        return atomWriter.writeAtomJson.mock.calls[0][2].netplan;
      };

      it('is null when no operator override is set, so the zone controller reads the live netplan atom', async () => {
        expect(await publishedNetplan({})).toBeNull();
      });

      it('carries the server override verbatim', async () => {
        expect(await publishedNetplan({ server: { netplanOverride: 'network: {version: 2}' } })).toBe(
          'network: {version: 2}',
        );
      });

      it('falls back to the device override when the server has none', async () => {
        expect(await publishedNetplan({ netplanOverride: 'network: {version: 3}' })).toBe('network: {version: 3}');
      });

      it('prefers the server override over the device one', async () => {
        expect(
          await publishedNetplan({
            netplanOverride: 'device-yaml',
            server: { netplanOverride: 'server-yaml' },
          }),
        ).toBe('server-yaml');
      });

      it('lets a blank server override shadow a device override, as the render path does', async () => {
        expect(
          await publishedNetplan({ netplanOverride: 'device-yaml', server: { netplanOverride: '   \n' } }),
        ).toBeNull();
      });

      it('treats a blank override as unset', async () => {
        expect(await publishedNetplan({ server: { netplanOverride: '   \n' } })).toBeNull();
      });
    });

    it('envelope-writes the record under device:{uuid}:device_record with ttl=0', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());

      await publisher.writeForDevice(DEVICE_UUID);

      const [zone, key, value, schema, ttl, opts] = atomWriter.writeAtomJson.mock.calls[0];
      expect(zone).toBe(ZONE_ID);
      expect(key).toBe(`device:${DEVICE_UUID}:device_record`);
      expect(schema).toBe(DeviceRecordSchema);
      expect(ttl).toBe(0);
      expect(opts).toEqual({ request_id: null });
      expect(value).toMatchObject({
        id: DEVICE_UUID,
        is_placeholder: false,
        status: 'ACTIVE',
        role: 'marketplace-hosts',
        device_type: 'dell-r740',
        serial_port_recommended: 'ttyS1',
        last_job_id: 'job-1',
        buildarch: null,
        live_os: 'brokkr-live-light',
        live_os_source: 'zone',
      });
      expect(value).not.toHaveProperty('tenant_id');
      expect(value).not.toHaveProperty('site_id');
      expect(value).not.toHaveProperty('location_id');
    });

    it('publishes the zone-resolved live OS on a placeholder record', async () => {
      await publisher.writePlaceholder({ mac: 'aa:bb:cc:dd:ee:01' }, { buildarch: null, zoneId: ZONE_ID });

      const [, , value] = atomWriter.writeAtomJson.mock.calls[0];
      expect(value).toMatchObject({ is_placeholder: true, live_os: 'brokkr-live', live_os_source: 'platform' });
    });

    it.each([DeviceRole.Server, DeviceRole.PDU, null])(
      'leaves device:{id}:telemetry alone for role %s: that atom changes only when its values do',
      async (role) => {
        prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow({ role }));

        await publisher.writeForDevice(DEVICE_UUID);

        const keys = atomWriter.writeMulti.mock.calls.flatMap(([, ops]) => ops.map((op: { key: string }) => op.key));
        expect(keys).not.toContain(`device:${DEVICE_UUID}:telemetry`);
      },
    );

    it('rotates pointers and writes them with the same ttl as the record (no-ttl for real devices)', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());

      await publisher.writeForDevice(DEVICE_UUID);

      expect(lastMutatorResult).not.toBeNull();
      const { extraOps, value } = lastMutatorResult!;
      const pointerSets = extraOps.filter((o) => o.op === 'set');
      expect(pointerSets).toHaveLength(5);
      for (const op of pointerSets) {
        expect(op.value).toBe(DEVICE_UUID);
        expect(op.ttl).toBeUndefined();
      }
      expect(value).toContain('device:lookup:mac:aa-bb-cc-dd-ee-ff');
      expect(value).toContain('device:lookup:ipmi_mac:11-22-33-44-55-66');
      expect(value).toContain('device:lookup:mac:11-22-33-44-55-66');
      expect(value).toContain('device:lookup:serial:sn-100');
      expect(value).toContain('device:lookup:system_uuid:550e8400-e29b-41d4-a716-446655440aaa');
    });

    it('asks the ownership service with the zone, the record id and the pointer keys', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());

      await publisher.writeForDevice(DEVICE_UUID);

      expect(ownership.decide).toHaveBeenCalledTimes(1);
      expect(ownership.decide).toHaveBeenCalledWith(ZONE_ID, DEVICE_UUID, lastMutatorResult!.value);
      expect(lastMutatorResult!.value).toEqual(
        expect.arrayContaining([
          'device:lookup:mac:aa-bb-cc-dd-ee-ff',
          'device:lookup:ipmi_mac:11-22-33-44-55-66',
          'device:lookup:mac:11-22-33-44-55-66',
          'device:lookup:serial:sn-100',
          'device:lookup:system_uuid:550e8400-e29b-41d4-a716-446655440aaa',
        ]),
      );
    });

    it('writes and tracks only the keys the decision allows', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());
      const refused = 'device:lookup:mac:aa-bb-cc-dd-ee-ff';
      ownership.decide.mockImplementationOnce(async (_zone: string, _id: string, keys: string[]) => ({
        mode: 'enforce',
        writableKeys: keys.filter((key) => key !== refused),
        conflicts: [{ pointerKey: refused, ownerDeviceId: 'other' }],
      }));

      await publisher.writeForDevice(DEVICE_UUID);

      const { extraOps, value } = lastMutatorResult!;
      expect(extraOps.filter((op) => op.op === 'set').map((op) => op.key)).not.toContain(refused);
      expect(value).not.toContain(refused);
      expect(value).toContain('device:lookup:serial:sn-100');
    });

    it('does not delete a refused key as a stale pointer', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());
      const refused = 'device:lookup:mac:aa-bb-cc-dd-ee-ff';
      ownership.decide.mockImplementationOnce(async (_zone: string, _id: string, keys: string[]) => ({
        mode: 'enforce',
        writableKeys: keys.filter((key) => key !== refused),
        conflicts: [{ pointerKey: refused, ownerDeviceId: 'other' }],
      }));
      atomWriter.watchAndExecMulti.mockImplementationOnce(
        async (
          _zone: string,
          _key: string,
          _schema: z.ZodSchema<unknown>,
          mutator: (current: string[] | null) => MutatorResult,
        ) => {
          lastMutatorResult = mutator([refused]);
          return { updated: true, attempts: 1 };
        },
      );

      await publisher.writeForDevice(DEVICE_UUID);

      const { extraOps, value } = lastMutatorResult!;
      expect(extraOps.filter((op) => op.key === refused)).toEqual([]);
      expect(value).not.toContain(refused);
    });

    it('publishes the serial pointer from systemSerial when the legacy serial is unset', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow({ serial: null, systemSerial: 'SYS-1' }));

      await publisher.writeForDevice(DEVICE_UUID);

      expect(prisma.device.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ select: expect.objectContaining({ systemSerial: true }) }),
      );
      expect(lastMutatorResult!.value).toContain('device:lookup:serial:sys-1');
    });

    it('DELs stale pointers when identifiers change between writes', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(
        makeDeviceRow({ interfaces: [{ macAddress: 'bb:bb:bb:bb:bb:bb', mgmtOnly: false, ipAddresses: [] }] }),
      );
      atomWriter.watchAndExecMulti.mockImplementationOnce(
        async (
          _zone: string,
          _key: string,
          _schema: z.ZodSchema<unknown>,
          mutator: (current: string[] | null) => MutatorResult,
        ) => {
          lastMutatorResult = mutator(['device:lookup:mac:aa-aa-aa-aa-aa-aa']);
          return { updated: true, attempts: 1 };
        },
      );

      await publisher.writeForDevice(DEVICE_UUID);

      const delOps = lastMutatorResult!.extraOps.filter((o) => o.op === 'del');
      expect(delOps).toContainEqual({ op: 'del', key: 'device:lookup:mac:aa-aa-aa-aa-aa-aa' });
      const setOps = lastMutatorResult!.extraOps.filter((o) => o.op === 'set');
      expect(setOps).toContainEqual(
        expect.objectContaining({ op: 'set', key: 'device:lookup:mac:bb-bb-bb-bb-bb-bb', value: DEVICE_UUID }),
      );
    });

    it('returns { written: true } and emits a mac pointer per interface MAC', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(
        makeDeviceRow({
          interfaces: [
            { macAddress: 'de:ad:be:ef:00:01', mgmtOnly: false, ipAddresses: [] },
            { macAddress: 'de:ad:be:ef:00:02', mgmtOnly: false, ipAddresses: [] },
            { macAddress: 'de:ad:be:ef:00:01', mgmtOnly: false, ipAddresses: [] },
          ],
        }),
      );

      const result = await publisher.writeForDevice(DEVICE_UUID);

      expect(result).toEqual({ written: true });
      const { value } = lastMutatorResult!;
      expect(value).toContain('device:lookup:mac:de-ad-be-ef-00-01');
      expect(value).toContain('device:lookup:mac:de-ad-be-ef-00-02');
      expect(value.filter((k) => k === 'device:lookup:mac:de-ad-be-ef-00-01')).toHaveLength(1);
    });

    it('repoints a stale placeholder MAC pointer to the real device via an interface MAC', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(
        makeDeviceRow({ interfaces: [{ macAddress: 'de:ad:be:ef:00:01', ipAddresses: [] }] }),
      );
      atomWriter.watchAndExecMulti.mockImplementationOnce(
        async (
          _zone: string,
          _key: string,
          _schema: z.ZodSchema<unknown>,
          mutator: (current: string[] | null) => MutatorResult,
        ) => {
          lastMutatorResult = mutator(['device:lookup:mac:de-ad-be-ef-00-01']);
          return { updated: true, attempts: 1 };
        },
      );

      await publisher.writeForDevice(DEVICE_UUID);

      const delOps = lastMutatorResult!.extraOps.filter((o) => o.op === 'del');
      expect(delOps).not.toContainEqual({ op: 'del', key: 'device:lookup:mac:de-ad-be-ef-00-01' });
      const setOps = lastMutatorResult!.extraOps.filter((o) => o.op === 'set');
      expect(setOps).toContainEqual(
        expect.objectContaining({
          op: 'set',
          key: 'device:lookup:mac:de-ad-be-ef-00-01',
          value: DEVICE_UUID,
        }),
      );
    });

    it.each([
      ['a claimed server opting out', { server: { netplanOverride: null, purgeTtys: true }, jobs: [] }, true],
      ['a claimed server left unset', { server: { netplanOverride: null, purgeTtys: null }, jobs: [] }, false],
      ['an unclaimed commission opting out', { server: null, jobs: [{ job: { purgeTtys: true } }] }, true],
      ['an unclaimed commission with no choice', { server: null, jobs: [] }, false],
      [
        'a claimed server over its stale commission job',
        { server: { netplanOverride: null, purgeTtys: false }, jobs: [{ job: { purgeTtys: true } }] },
        false,
      ],
    ])('publishes purge_ttys for %s', async (_label, row, expected) => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow(row));

      await publisher.writeForDevice(DEVICE_UUID);

      expect(atomWriter.writeAtomJson.mock.calls[0][2].purge_ttys).toBe(expected);
    });

    it('reads the zone eastWestNetworkType into location_network_type', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());
      prisma.zone.findUnique.mockResolvedValue({ eastWestNetworkType: 'ROCE' });

      await publisher.writeForDevice(DEVICE_UUID);

      const value = atomWriter.writeAtomJson.mock.calls[0][2];
      expect(value.location_network_type).toBe('roce');
    });

    it('flags is_vpc true when the device zone networkType is VPC', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow({ zone: { networkType: 'VPC' } }));
      prisma.zone.findUnique.mockResolvedValue({ eastWestNetworkType: 'ROCE' });

      await publisher.writeForDevice(DEVICE_UUID);

      const value = atomWriter.writeAtomJson.mock.calls[0][2];
      expect(value.is_vpc).toBe(true);
      expect(value.location_network_type).toBe('roce');
    });

    it('keeps is_vpc false when the device zone networkType is not VPC', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow({ zone: { networkType: 'FLAT' } }));

      await publisher.writeForDevice(DEVICE_UUID);

      const value = atomWriter.writeAtomJson.mock.calls[0][2];
      expect(value.is_vpc).toBe(false);
    });

    it('emits platform_tags and installed_os/rescue_os from the active deployment', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());
      prisma.tagAssignment.findMany.mockResolvedValueOnce([{ tag: { slug: 'vm' } }, { tag: { slug: 'compute' } }]);
      prisma.deployment.findFirst.mockResolvedValueOnce({
        baseLayer: { slug: 'ubuntu-24.04' },
        rescueLayer: { slug: 'brokkr-discovery' },
      });

      await publisher.writeForDevice(DEVICE_UUID);

      const value = atomWriter.writeAtomJson.mock.calls[0][2];
      expect(value.platform_tags).toEqual(['compute', 'vm']);
      expect(value.installed_os).toBe('ubuntu-24.04');
      expect(value.rescue_os).toBe('brokkr-discovery');
    });

    it('leaves rescue_os null when the deployment has no rescue OS', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());
      prisma.deployment.findFirst.mockResolvedValueOnce({
        baseLayer: { slug: 'ubuntu-24.04' },
        rescueLayer: null,
      });

      await publisher.writeForDevice(DEVICE_UUID);

      const value = atomWriter.writeAtomJson.mock.calls[0][2];
      expect(value.installed_os).toBe('ubuntu-24.04');
      expect(value.rescue_os).toBeNull();
    });

    it('null installed_os/rescue_os + tag slugs when there is no active deployment', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());
      prisma.tagAssignment.findMany.mockResolvedValueOnce([{ tag: { slug: 'managed' } }]);

      await publisher.writeForDevice(DEVICE_UUID);

      const value = atomWriter.writeAtomJson.mock.calls[0][2];
      expect(value.installed_os).toBeNull();
      expect(value.rescue_os).toBeNull();
      expect(value.platform_tags).toEqual(['managed']);
      expect(atomWriter.writeAtomJson).toHaveBeenCalledOnce();
    });

    it("publishes the device's tag slugs as platform tags", async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());
      prisma.tagAssignment.findMany.mockResolvedValueOnce([
        { tag: { slug: 'VM' } },
        { tag: { slug: 'Compute' } },
        { tag: { slug: null } },
        { tag: { slug: 'compute' } },
      ]);

      await publisher.writeForDevice(DEVICE_UUID);

      expect(prisma.tagAssignment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { objectType: TagObjectType.DEVICE, objectId: DEVICE_UUID } }),
      );
      const value = atomWriter.writeAtomJson.mock.calls[0][2];
      expect(value.platform_tags).toEqual(['compute', 'vm']);
    });

    it.each([
      [{ slug: 'poweredge-xe9680', liveKernelParams: ['pci=noats'] }, ['pci=noats']],
      [{ slug: 'dell-r740', liveKernelParams: [] }, []],
      [null, []],
    ])('publishes the live kernel params of device model %j as %j', async (deviceModel, expected) => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow({ deviceModel }));

      await publisher.writeForDevice(DEVICE_UUID);

      expect(atomWriter.writeAtomJson.mock.calls[0][2].live_kernel_params).toEqual(expected);
    });

    it('publishes an empty list for a device with no tags', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());

      await publisher.writeForDevice(DEVICE_UUID);

      const value = atomWriter.writeAtomJson.mock.calls[0][2];
      expect(value.platform_tags).toEqual([]);
    });

    it('does not overwrite the telemetry atom for a monitored role on a stale-race skip (newer publish owns it)', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow({ role: DeviceRole.Server }));
      atomWriter.writeAtomJson.mockResolvedValueOnce({ written: false, reason: 'stale' });

      await publisher.writeForDevice(DEVICE_UUID);

      expect(atomWriter.writeMulti).not.toHaveBeenCalled();
    });

    it('skips pointer rotation when the record write is stale (written=false)', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());
      atomWriter.writeAtomJson.mockResolvedValueOnce({ written: false, reason: 'stale' });

      const result = await publisher.writeForDevice(DEVICE_UUID);

      expect(result).toEqual({ written: false, reason: 'stale' });
      expect(atomWriter.writeAtomJson).toHaveBeenCalledTimes(1);
      expect(atomWriter.watchAndExecMulti).not.toHaveBeenCalled();
    });

    it('skips the ownership read when the record write is stale', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());
      atomWriter.writeAtomJson.mockResolvedValueOnce({ written: false, reason: 'stale' });

      await publisher.writeForDevice(DEVICE_UUID);

      expect(ownership.decide).not.toHaveBeenCalled();
    });

    it('returns { written: false, reason: "role-not-published" } for a non-allow-listed role', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow({ role: DeviceRole.Switch }));

      const result = await publisher.writeForDevice(DEVICE_UUID);

      expect(result).toEqual({ written: false, reason: 'role-not-published' });
      expect(atomWriter.writeAtomJson).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the device is missing', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(null);
      await expect(publisher.writeForDevice(DEVICE_UUID)).rejects.toThrow(/not found/i);
      expect(atomWriter.writeAtomJson).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when the device has no zoneId', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow({ zoneId: null }));
      await expect(publisher.writeForDevice(DEVICE_UUID)).rejects.toThrow(/not assigned to a zone/i);
    });

    it('publishes no lookup pointers for BIOS placeholder serials or uuid', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(
        makeDeviceRow({
          serial: 'To Be Filled By O.E.M.',
          chassisSerial: '01234567890123456789AB',
          baseboardSerial: 'System Serial Number',
          systemUuid: 'Not Specified',
        }),
      );

      await publisher.writeForDevice(DEVICE_UUID);

      const { value } = lastMutatorResult!;
      expect(value).toContain('device:lookup:mac:aa-bb-cc-dd-ee-ff');
      expect(value).toContain('device:lookup:ipmi_mac:11-22-33-44-55-66');
      for (const prefix of [
        'device:lookup:serial:',
        'device:lookup:chassis_serial:',
        'device:lookup:board_serial:',
        'device:lookup:system_uuid:',
      ]) {
        expect(value.some((key) => key.startsWith(prefix))).toBe(false);
      }
    });
  });

  describe('bootIntent', () => {
    const NOW = Date.parse('2026-12-18T10:00:00.000Z');
    const record = () => atomWriter.writeAtomJson.mock.calls[0][2];

    beforeEach(() => {
      vi.spyOn(Date, 'now').mockReturnValue(NOW);
    });

    it('publishes a provision intent that ends 24 hours after the publish for an open provision job', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(
        makeDeviceRow({ lifecycleJobs: [{ id: 'job-1', jobType: JobType.Provision }] }),
      );

      await publisher.writeForDevice(DEVICE_UUID);

      expect(record().bootIntent).toEqual({
        kind: 'provision',
        plan_id: 'job-1',
        not_after: new Date(NOW + 24 * 3_600_000).toISOString(),
      });
    });

    it('publishes an own bootIntent key with null when no job or rescue expects a boot', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(makeDeviceRow());

      await publisher.writeForDevice(DEVICE_UUID);

      expect(Object.prototype.hasOwnProperty.call(record(), 'bootIntent')).toBe(true);
      expect(record().bootIntent).toBeNull();
    });

    const qualifyRow = (lifecycleStatus: ServerLifecycleStatus, overrides: Partial<Record<string, unknown>> = {}) =>
      makeDeviceRow({
        role: null,
        lastJobId: 'qualify-plan',
        server: { netplanOverride: null, lifecycleStatus },
        ...overrides,
      });

    it('publishes a deprovision intent with the plan id of the wipe for a qualify device under wipe', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(qualifyRow(ServerLifecycleStatus.DEPROVISIONING));

      await publisher.writeForDevice(DEVICE_UUID);

      expect(record().bootIntent).toEqual({
        kind: 'deprovision',
        plan_id: 'qualify-plan',
        not_after: new Date(NOW + 24 * 3_600_000).toISOString(),
      });
    });

    it('keeps the plan id of the wipe while the commission job is still open', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(
        qualifyRow(ServerLifecycleStatus.DEPROVISIONING, { jobs: [{ id: DEVICE_UUID, job: {} }] }),
      );

      await publisher.writeForDevice(DEVICE_UUID);

      expect(record().bootIntent).toMatchObject({ kind: 'deprovision', plan_id: 'qualify-plan' });
    });

    it('publishes a provision intent with the commission plan id for a qualify device under provision', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(qualifyRow(ServerLifecycleStatus.PROVISIONING));

      await publisher.writeForDevice(DEVICE_UUID);

      expect(record().bootIntent).toMatchObject({ kind: 'provision', plan_id: DEVICE_UUID });
    });

    it.each([ServerLifecycleStatus.INVENTORY, ServerLifecycleStatus.FAILED])(
      'publishes null for a qualify device whose run ended in %s',
      async (lifecycleStatus) => {
        prisma.device.findUnique.mockResolvedValueOnce(qualifyRow(lifecycleStatus));

        await publisher.writeForDevice(DEVICE_UUID);

        expect(record().bootIntent).toBeNull();
      },
    );

    it('publishes null for a qualify device under wipe with no plan id', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(
        qualifyRow(ServerLifecycleStatus.DEPROVISIONING, { lastJobId: null }),
      );

      await publisher.writeForDevice(DEVICE_UUID);

      expect(record().bootIntent).toBeNull();
    });

    it('publishes null for a commissioned server under wipe with no open lifecycle job', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(
        qualifyRow(ServerLifecycleStatus.DEPROVISIONING, { role: DeviceRole.Server }),
      );

      await publisher.writeForDevice(DEVICE_UUID);

      expect(record().bootIntent).toBeNull();
    });

    it('writes null on a placeholder record', async () => {
      await publisher.writePlaceholder({ mac: 'aa:bb:cc:dd:ee:ff' }, { buildarch: null, zoneId: ZONE_ID });

      expect(record().bootIntent).toBeNull();
    });

    it('refreshes each open intent and counts a failed write', async () => {
      prisma.device.findMany.mockResolvedValueOnce([{ id: 'd1' }, { id: 'd2' }]);
      const write = vi
        .spyOn(publisher, 'writeForDevice')
        .mockResolvedValueOnce({ written: true })
        .mockRejectedValueOnce(new Error('redis down'));

      await expect(publisher.refreshOpenBootIntents()).resolves.toEqual({ refreshed: 1, failed: 1 });

      expect(write).toHaveBeenCalledTimes(2);
      expect(prisma.device.findMany.mock.calls[0][0].where.OR).toEqual([
        { lifecycleJobs: { some: OPEN_BOOT_INTENT_LIFECYCLE_JOB_WHERE } },
        { jobs: { some: OPEN_COMMISSION_JOB_WHERE } },
        OPEN_QUALIFY_RUN_DEVICE_WHERE,
        { server: { deployments: { some: { endDate: null, rescueLayerId: { not: null } } } } },
      ]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('boot intent refresh failed for d2'));
    });
  });

  describe('writePlaceholder', () => {
    it('writes an envelope-wrapped record under the deterministic placeholder id with placeholder TTL', async () => {
      const bundle = { mac: 'aa:bb:cc:dd:ee:ff' };
      const { id, result } = await publisher.writePlaceholder(bundle, {
        buildarch: 'amd64-x86_64',
        zoneId: ZONE_ID,
        requestId: 'req-1',
      });

      expect(id).toBe(placeholderIdFromBundle(bundle));
      expect(result).toEqual({ written: true });

      const [zone, key, value, schema, ttl, opts] = atomWriter.writeAtomJson.mock.calls[0];
      expect(zone).toBe(ZONE_ID);
      expect(key).toBe(`device:${id}:device_record`);
      expect(schema).toBe(DeviceRecordSchema);
      expect(ttl).toBe(TTL_PLACEHOLDER_DEVICE_RECORD_SECONDS);
      expect(opts).toEqual({ request_id: 'req-1' });
      expect(value.id).toBe(id);
      expect(value.is_placeholder).toBe(true);
      expect(value.buildarch).toBe('amd64-x86_64');
      expect(value.status).toBeNull();
      expect(value).not.toHaveProperty('tenant_id');
      expect(value).not.toHaveProperty('site_id');
      expect(value).not.toHaveProperty('location_id');
      expect(value.location_network_type).toBeNull();
      expect(value.is_vpc).toBe(false);
    });

    it('asks the ownership service with the placeholder id', async () => {
      const bundle = { mac: 'aa:bb:cc:dd:ee:ff' };
      const { id } = await publisher.writePlaceholder(bundle, {
        buildarch: 'amd64-x86_64',
        zoneId: ZONE_ID,
        requestId: 'req-1',
      });

      expect(ownership.decide).toHaveBeenCalledWith(ZONE_ID, id, expect.arrayContaining([expect.any(String)]));
    });

    it('produces a placeholder that passes the real DeviceRecordSchema with no dropped required fields', async () => {
      await publisher.writePlaceholder(
        { mac: 'aa:bb:cc:dd:ee:ff' },
        { buildarch: 'amd64-x86_64', zoneId: ZONE_ID, requestId: 'req-1' },
      );

      const value = atomWriter.writeAtomJson.mock.calls[0][2];
      expect(value.serial_baud_recommended).toBeNull();
      expect(DeviceRecordSchema.safeParse(value).success).toBe(true);
    });

    it('writes pointers with the placeholder TTL so they expire alongside the record', async () => {
      await publisher.writePlaceholder({ mac: 'aa:bb:cc:dd:ee:ff' }, { buildarch: null, zoneId: ZONE_ID });

      const pointerSets = lastMutatorResult!.extraOps.filter((o) => o.op === 'set');
      expect(pointerSets).toHaveLength(1);
      expect(pointerSets[0].ttl).toBe(TTL_PLACEHOLDER_DEVICE_RECORD_SECONDS);
    });

    it('throws BadRequestException when the bundle has no identifiers', async () => {
      await expect(publisher.writePlaceholder({}, { buildarch: null, zoneId: ZONE_ID })).rejects.toThrow(
        /at least one identifier/i,
      );
      expect(atomWriter.writeAtomJson).not.toHaveBeenCalled();
    });

    it('rejects a bundle whose only identifiers are BIOS placeholders', async () => {
      await expect(
        publisher.writePlaceholder(
          { serial: 'Unknown', chassis_serial: 'Default string' },
          { buildarch: null, zoneId: ZONE_ID },
        ),
      ).rejects.toThrow(/at least one identifier/i);
      expect(atomWriter.writeAtomJson).not.toHaveBeenCalled();
    });

    it('writes only the real mac pointer when the placeholder bundle also carries BIOS filler', async () => {
      await publisher.writePlaceholder(
        { mac: 'aa:bb:cc:dd:ee:ff', serial: 'Unknown', chassis_serial: 'Default string' },
        { buildarch: null, zoneId: ZONE_ID },
      );

      expect(lastMutatorResult!.value).toEqual(['device:lookup:mac:aa-bb-cc-dd-ee-ff']);
    });

    it('logs no pointer count of the bundle when the decision refuses every pointer', async () => {
      ownership.decide.mockImplementationOnce(async () => ({
        mode: 'enforce',
        writableKeys: [],
        conflicts: [{ pointerKey: 'device:lookup:mac:aa-bb-cc-dd-ee-ff', ownerDeviceId: 'other' }],
      }));

      await publisher.writePlaceholder({ mac: 'aa:bb:cc:dd:ee:ff' }, { buildarch: null, zoneId: ZONE_ID });

      const logged = logger.log.mock.calls.map(([line]) => String(line));
      expect(logged.find((line) => line.startsWith('Wrote placeholder device_record'))).not.toMatch(/pointers=/);
      expect(logged.find((line) => line.startsWith('Published device_record'))).toContain('pointers=0');
    });

    it('surfaces a stale skip: warns and returns { written: false } without logging success', async () => {
      atomWriter.writeAtomJson.mockResolvedValueOnce({ written: false, reason: 'stale' });

      const bundle = { mac: 'aa:bb:cc:dd:ee:ff' };
      const { id, result } = await publisher.writePlaceholder(bundle, { buildarch: null, zoneId: ZONE_ID });

      expect(id).toBe(placeholderIdFromBundle(bundle));
      expect(result).toEqual({ written: false, reason: 'stale' });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/SKIPPED placeholder device_record/i));
      expect(logger.log).not.toHaveBeenCalledWith(expect.stringMatching(/Wrote placeholder device_record/i));
    });
  });

  describe('delete', () => {
    it('compare-and-deletes tracked + identifier pointers valued with the device id, then DELs the 15 owned atoms', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(teardownRow());
      atomWriter.readJson.mockResolvedValueOnce([
        'device:lookup:mac:aa-bb-cc-dd-ee-ff',
        'device:lookup:mac:old-old-old-old-old-old',
      ]);

      await publisher.delete(DEVICE_UUID);

      expect(atomWriter.deleteKeysIfValue).toHaveBeenCalledTimes(1);
      const [pointerZone, pointerKeys, expectedValue] = atomWriter.deleteKeysIfValue.mock.calls[0];
      expect(pointerZone).toBe(ZONE_ID);
      expect(expectedValue).toBe(DEVICE_UUID);
      expect(pointerKeys).toContain('device:lookup:mac:aa-bb-cc-dd-ee-ff');
      expect(pointerKeys).toContain('device:lookup:mac:old-old-old-old-old-old');
      expect(pointerKeys).toContain('device:lookup:serial:sn-100');
      expect(pointerKeys).toHaveLength(3);

      expect(atomWriter.writeMulti).toHaveBeenCalledTimes(1);
      const [zone, operations] = atomWriter.writeMulti.mock.calls[0];
      expect(zone).toBe(ZONE_ID);
      expect(operations).toHaveLength(15);
      expect(operations.map((o: { key: string }) => o.key)).toEqual(OWNED_ATOM_KEYS);
      expect(operations.every((o: { op: string }) => o.op === 'del')).toBe(true);
    });

    it('tears down the serial pointer published from systemSerial', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(teardownRow({ serial: null, systemSerial: 'SYS-1' }));
      atomWriter.readJson.mockResolvedValueOnce([]);

      await publisher.delete(DEVICE_UUID);

      expect(prisma.device.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ select: expect.objectContaining({ systemSerial: true }) }),
      );
      const [, pointerKeys] = atomWriter.deleteKeysIfValue.mock.calls[0];
      expect(pointerKeys).toContain('device:lookup:serial:sys-1');
    });

    it('never DELs a pointer key through the MULTI, only through the compare', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(teardownRow());
      atomWriter.readJson.mockResolvedValueOnce(['device:lookup:mac:aa-bb-cc-dd-ee-ff']);

      await publisher.delete(DEVICE_UUID);

      const [, operations] = atomWriter.writeMulti.mock.calls[0];
      const keys = operations.map((o: { key: string }) => o.key);
      expect(keys.some((key: string) => key.startsWith('device:lookup:'))).toBe(false);
    });

    it('runs the pointer compare before the owned-atom MULTI so a crash leaves the tracking key', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(teardownRow());
      const order: string[] = [];
      atomWriter.deleteKeysIfValue.mockImplementation(async () => {
        order.push('compare');
        return 1;
      });
      atomWriter.writeMulti.mockImplementation(async () => {
        order.push('multi');
      });

      await publisher.delete(DEVICE_UUID);

      expect(order).toEqual(['compare', 'multi']);
    });

    it('does not reach the MULTI when the pointer compare rejects', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(teardownRow());
      atomWriter.deleteKeysIfValue.mockRejectedValueOnce(new Error('redis down'));

      await expect(publisher.delete(DEVICE_UUID)).rejects.toThrow('redis down');

      expect(atomWriter.writeMulti).not.toHaveBeenCalled();
    });

    it('includes soft-deleted NICs in the identifier fallback (no deletedAt filter on interfaces)', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(teardownRow());

      await publisher.delete(DEVICE_UUID);

      const select = prisma.device.findUnique.mock.calls[0][0].select;
      expect(select.interfaces.where).toBeUndefined();
      expect(select.interfaces.select).toEqual({ macAddress: true, mgmtOnly: true });
    });

    it('tolerates a corrupt tracking key and falls back to identifier-derived pointers', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(teardownRow({ serial: null }));
      atomWriter.readJson.mockRejectedValueOnce(new Error('malformed'));

      await publisher.delete(DEVICE_UUID);

      const [, pointerKeys] = atomWriter.deleteKeysIfValue.mock.calls[0];
      expect(pointerKeys).toEqual(['device:lookup:mac:aa-bb-cc-dd-ee-ff']);
      expect(atomWriter.writeMulti).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unreadable'));
    });

    it('tears down a soft-deleted (tombstoned) row — the deletedAt filter must NOT exclude it', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(teardownRow({ deletedAt: new Date() }));
      atomWriter.readJson.mockResolvedValueOnce(['device:lookup:mac:aa-bb-cc-dd-ee-ff']);

      await publisher.delete(DEVICE_UUID);

      const where = prisma.device.findUnique.mock.calls[0][0].where;
      expect(where).toEqual({ id: DEVICE_UUID });
      const [pointerZone, pointerKeys] = atomWriter.deleteKeysIfValue.mock.calls[0];
      expect(pointerZone).toBe(ZONE_ID);
      expect(pointerKeys).toContain('device:lookup:mac:aa-bb-cc-dd-ee-ff');
      expect(atomWriter.writeMulti).toHaveBeenCalledTimes(1);
      const [zone, operations] = atomWriter.writeMulti.mock.calls[0];
      expect(zone).toBe(ZONE_ID);
      expect(operations.map((o: { key: string }) => o.key)).toEqual(OWNED_ATOM_KEYS);
    });

    it('is a logged no-op (does not throw) when the device row is absent', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(null);

      await expect(publisher.delete(DEVICE_UUID)).resolves.toBeUndefined();

      expect(atomWriter.deleteKeysIfValue).not.toHaveBeenCalled();
      expect(atomWriter.writeMulti).not.toHaveBeenCalled();
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('row not found'));
    });

    it('is a logged no-op (does not throw) for a zoneless device — no zone-prefixed atoms exist', async () => {
      prisma.device.findUnique.mockResolvedValueOnce({
        id: DEVICE_UUID,
        zoneId: null,
        macAddress: 'aa:bb:cc:dd:ee:ff',
        mgmtMac: null,
        serial: 'SN-100',
        systemUuid: null,
        chassisSerial: null,
        baseboardSerial: null,
        interfaces: [],
      });

      await expect(publisher.delete(DEVICE_UUID)).resolves.toBeUndefined();

      expect(atomWriter.writeMulti).not.toHaveBeenCalled();
      expect(atomWriter.deleteKeysIfValue).not.toHaveBeenCalled();
      expect(atomWriter.readJson).not.toHaveBeenCalled();
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('no zone assigned'));
    });
  });

  describe('deleteTombstones', () => {
    it('loads the rows in one findMany without a deletedAt filter and tears every id down', async () => {
      prisma.device.findMany.mockResolvedValueOnce([
        teardownRow(),
        teardownRow({ id: 'other-1', serial: 'SN-200', interfaces: [] }),
      ]);

      const outcome = await publisher.deleteTombstones(ZONE_ID, [DEVICE_UUID, 'other-1']);

      expect(outcome).toEqual({ tornDown: 2, failed: 0 });
      expect(prisma.device.findMany).toHaveBeenCalledTimes(1);
      const args = prisma.device.findMany.mock.calls[0][0];
      expect(args.where).toEqual({ id: { in: [DEVICE_UUID, 'other-1'] } });
      expect(args.select.interfaces).toEqual({ select: { macAddress: true, mgmtOnly: true } });
      expect(atomWriter.deleteKeysIfValue).toHaveBeenNthCalledWith(
        1,
        ZONE_ID,
        expect.arrayContaining(['device:lookup:serial:sn-100', 'device:lookup:mac:aa-bb-cc-dd-ee-ff']),
        DEVICE_UUID,
      );
      expect(atomWriter.deleteKeysIfValue).toHaveBeenNthCalledWith(
        2,
        ZONE_ID,
        ['device:lookup:serial:sn-200'],
        'other-1',
      );
      expect(atomWriter.writeMulti).toHaveBeenCalledTimes(2);
      expect(atomWriter.writeMulti.mock.calls[1][1][0]).toEqual({ op: 'del', key: 'device:other-1:device_record' });
    });

    it('still tears down an id whose row is gone, using the tracking key alone', async () => {
      prisma.device.findMany.mockResolvedValueOnce([]);
      atomWriter.readJson.mockResolvedValueOnce(['device:lookup:mac:aa-bb-cc-dd-ee-ff']);

      const outcome = await publisher.deleteTombstones(ZONE_ID, [DEVICE_UUID]);

      expect(outcome).toEqual({ tornDown: 1, failed: 0 });
      expect(atomWriter.deleteKeysIfValue).toHaveBeenCalledWith(
        ZONE_ID,
        ['device:lookup:mac:aa-bb-cc-dd-ee-ff'],
        DEVICE_UUID,
      );
      expect(atomWriter.writeMulti).toHaveBeenCalledTimes(1);
      expect(atomWriter.writeMulti.mock.calls[0][1].map((o: { key: string }) => o.key)).toEqual(OWNED_ATOM_KEYS);
    });

    it('counts a rejected pointer compare as failed and keeps tearing down the rest', async () => {
      prisma.device.findMany.mockResolvedValueOnce([teardownRow(), teardownRow({ id: 'other-1' })]);
      atomWriter.deleteKeysIfValue.mockRejectedValueOnce(new Error('redis down'));

      const outcome = await publisher.deleteTombstones(ZONE_ID, [DEVICE_UUID, 'other-1']);

      expect(outcome).toEqual({ tornDown: 1, failed: 1 });
      expect(atomWriter.writeMulti).toHaveBeenCalledTimes(1);
      expect(atomWriter.writeMulti.mock.calls[0][1][0]).toEqual({ op: 'del', key: 'device:other-1:device_record' });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(DEVICE_UUID));
    });

    it('is a no-op for an empty id list', async () => {
      expect(await publisher.deleteTombstones(ZONE_ID, [])).toEqual({ tornDown: 0, failed: 0 });

      expect(prisma.device.findMany).not.toHaveBeenCalled();
      expect(atomWriter.writeMulti).not.toHaveBeenCalled();
    });
  });

  describe('deleteOrphan', () => {
    it('reads the record envelope leniently and returns placeholder without deleting anything', async () => {
      atomWriter.readAtom.mockResolvedValueOnce({ is_placeholder: true });

      const outcome = await publisher.deleteOrphan(ZONE_ID, DEVICE_UUID);

      expect(outcome).toBe('placeholder');
      const [zone, key, schema] = atomWriter.readAtom.mock.calls[0];
      expect(zone).toBe(ZONE_ID);
      expect(key).toBe(`device:${DEVICE_UUID}:device_record`);
      expect(schema.parse({ id: DEVICE_UUID, is_placeholder: true, netplan: null })).toEqual({ is_placeholder: true });
      expect(schema.parse({})).toEqual({ is_placeholder: false });
      expect(atomWriter.readJson).not.toHaveBeenCalled();
      expect(atomWriter.deleteKeysIfValue).not.toHaveBeenCalled();
      expect(atomWriter.writeMulti).not.toHaveBeenCalled();
    });

    it('tears down a real record with its tracked pointers', async () => {
      atomWriter.readAtom.mockResolvedValueOnce({ is_placeholder: false });
      atomWriter.readJson.mockResolvedValueOnce(['device:lookup:mac:aa-bb-cc-dd-ee-ff']);

      const outcome = await publisher.deleteOrphan(ZONE_ID, DEVICE_UUID);

      expect(outcome).toBe('deleted');
      expect(prisma.device.findUnique).not.toHaveBeenCalled();
      expect(atomWriter.deleteKeysIfValue).toHaveBeenCalledWith(
        ZONE_ID,
        ['device:lookup:mac:aa-bb-cc-dd-ee-ff'],
        DEVICE_UUID,
      );
      expect(atomWriter.writeMulti.mock.calls[0][1].map((o: { key: string }) => o.key)).toEqual(OWNED_ATOM_KEYS);
    });

    it('tears down a record-less id (absent or failed envelope) from its tracking key alone', async () => {
      atomWriter.readAtom.mockResolvedValueOnce(null);
      atomWriter.readJson.mockResolvedValueOnce(['device:lookup:mac:aa-bb-cc-dd-ee-ff']);

      const outcome = await publisher.deleteOrphan(ZONE_ID, DEVICE_UUID);

      expect(outcome).toBe('deleted');
      expect(atomWriter.deleteKeysIfValue).toHaveBeenCalledWith(
        ZONE_ID,
        ['device:lookup:mac:aa-bb-cc-dd-ee-ff'],
        DEVICE_UUID,
      );
      expect(atomWriter.writeMulti).toHaveBeenCalledTimes(1);
    });

    it('tears down an id with neither record nor tracking key (only netplan or secret atoms left)', async () => {
      const outcome = await publisher.deleteOrphan(ZONE_ID, DEVICE_UUID);

      expect(outcome).toBe('deleted');
      expect(atomWriter.deleteKeysIfValue).toHaveBeenCalledWith(ZONE_ID, [], DEVICE_UUID);
      expect(atomWriter.writeMulti).toHaveBeenCalledTimes(1);
      expect(atomWriter.writeMulti.mock.calls[0][1].map((o: { key: string }) => o.key)).toEqual(OWNED_ATOM_KEYS);
    });

    it('propagates a malformed record envelope and deletes nothing', async () => {
      atomWriter.readAtom.mockRejectedValueOnce(new Error('Atom envelope schema mismatch'));

      await expect(publisher.deleteOrphan(ZONE_ID, DEVICE_UUID)).rejects.toThrow(/envelope schema mismatch/);

      expect(atomWriter.deleteKeysIfValue).not.toHaveBeenCalled();
      expect(atomWriter.writeMulti).not.toHaveBeenCalled();
    });
  });

  describe('writeForDevice({ supersedePlaceholders }): commissioning a machine a placeholder holds', () => {
    const NEW_DEVICE_ID = '9b3c8f1e-0d2a-4c5b-8e7f-6a1b2c3d4e5f';
    const OTHER_DEVICE_ID = '7e6d5c4b-3a29-4180-9f8e-7d6c5b4a3921';
    const BMC_MAC = 'E0:07:1B:FB:B4:92';
    const BOOT_NIC_MAC = '80:61:5f:11:ce:43';
    const SYSTEM_UUID = '32353537-3835-584d-5136-333930374231';
    const SERIAL = 'MXQ63907B1';
    const ZCTRL_LOOKUP_ORDER: DeviceLookupKind[] = [
      'mac',
      'ipmi_mac',
      'system_uuid',
      'serial',
      'chassis_serial',
      'board_serial',
    ];
    const chainRequest: Partial<Record<DeviceLookupKind, string>> = {
      mac: BOOT_NIC_MAC,
      ipmi_mac: BMC_MAC,
      system_uuid: SYSTEM_UUID,
      serial: SERIAL,
      chassis_serial: SERIAL,
      board_serial: SERIAL,
    };
    const decommissionedIncarnation = {
      id: OTHER_DEVICE_ID,
      zoneId: ZONE_ID,
      serial: SERIAL,
      systemUuid: SYSTEM_UUID,
      chassisSerial: SERIAL,
      baseboardSerial: SERIAL,
      interfaces: [
        { macAddress: BMC_MAC.toLowerCase(), mgmtOnly: true },
        { macAddress: BOOT_NIC_MAC, mgmtOnly: false },
      ],
    };
    const commissioningRow = () =>
      makeDeviceRow({
        id: NEW_DEVICE_ID,
        role: null,
        status: 'PLANNED',
        serial: null,
        systemUuid: null,
        interfaces: [{ macAddress: BMC_MAC, mgmtOnly: true, ipAddresses: [] }],
      });
    const envelopeSchema = z.object({ value: z.unknown() });

    let store: Map<string, string>;

    function applyOps(ops: Array<{ op: 'set' | 'del'; key: string; value?: string }>): void {
      for (const op of ops) {
        if (op.op === 'del') store.delete(op.key);
        else store.set(op.key, op.value ?? '');
      }
    }

    function zctrlResolves(): string | null {
      for (const kind of ZCTRL_LOOKUP_ORDER) {
        const value = chainRequest[kind];
        const owner = value ? store.get(deviceLookup(kind, value)) : undefined;
        if (owner) return owner;
      }
      return null;
    }

    beforeEach(() => {
      store = new Map();
      atomWriter.writeAtomJson.mockImplementation(async (_zone: string, key: string, value: unknown) => {
        store.set(key, JSON.stringify({ status: 'ok', value }));
        return { written: true };
      });
      atomWriter.watchAndExecMulti.mockImplementation(
        async (
          _zone: string,
          key: string,
          schema: z.ZodSchema<string[]>,
          mutator: (current: string[] | null) => MutatorResult,
        ) => {
          const raw = store.get(key);
          const { value, extraOps } = mutator(raw ? schema.parse(JSON.parse(raw)) : null);
          applyOps(extraOps);
          store.set(key, JSON.stringify(value));
          return { updated: true, attempts: 1 };
        },
      );
      atomWriter.readStrings.mockImplementation(async (_zone: string, keys: string[]) =>
        keys.map((key) => store.get(key) ?? null),
      );
      atomWriter.readAtom.mockImplementation(async (_zone: string, key: string, schema: z.ZodSchema<unknown>) => {
        const raw = store.get(key);
        return raw ? schema.parse(envelopeSchema.parse(JSON.parse(raw)).value) : null;
      });
      atomWriter.readJson.mockImplementation(async (_zone: string, key: string, schema: z.ZodSchema<unknown>) => {
        const raw = store.get(key);
        return raw ? schema.parse(JSON.parse(raw)) : null;
      });
      atomWriter.deleteKeysIfValue.mockImplementation(async (_zone: string, keys: string[], expected: string) => {
        const owned = keys.filter((key) => store.get(key) === expected);
        owned.forEach((key) => store.delete(key));
        return owned.length;
      });
      atomWriter.writeMulti.mockImplementation(async (_zone: string, ops: Parameters<typeof applyOps>[0]) =>
        applyOps(ops),
      );
    });

    it('the boot resolves to the commissioning device, not a placeholder minted off a boot with no IPMI facts', async () => {
      const { id: placeholderId } = await publisher.writePlaceholder(
        { mac: BOOT_NIC_MAC, system_uuid: SYSTEM_UUID, serial: SERIAL, chassis_serial: SERIAL, board_serial: SERIAL },
        { buildarch: 'x86_64', zoneId: ZONE_ID },
      );
      expect(zctrlResolves()).toBe(placeholderId);
      prisma.device.findUnique.mockResolvedValueOnce(commissioningRow());
      prisma.device.findMany.mockResolvedValueOnce([decommissionedIncarnation]);

      const result = await publisher.writeForDevice(NEW_DEVICE_ID, { supersedePlaceholders: true });

      expect(result).toEqual({ written: true });
      expect(zctrlResolves()).toBe(NEW_DEVICE_ID);
      expect(
        [...store.entries()].filter(([key, value]) => key.includes(placeholderId) || value === placeholderId),
      ).toEqual([]);
    });

    it('looks up the newest earlier incarnations by BMC MAC among tombstones only', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(commissioningRow());

      await publisher.writeForDevice(NEW_DEVICE_ID, { supersedePlaceholders: true });

      expect(prisma.device.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.device.findMany).toHaveBeenCalledWith({
        where: {
          id: { not: NEW_DEVICE_ID },
          deletedAt: { not: null },
          interfaces: { some: { OR: [{ macAddress: { equals: BMC_MAC, mode: 'insensitive' } }] } },
        },
        select: {
          id: true,
          zoneId: true,
          serial: true,
          systemSerial: true,
          systemUuid: true,
          chassisSerial: true,
          baseboardSerial: true,
          interfaces: { select: { macAddress: true, mgmtOnly: true } },
        },
        orderBy: { deletedAt: 'desc' },
        take: 50,
      });
    });

    it('retires a placeholder that shares a pointer with the new device, all of its pointers with it', async () => {
      const { id: placeholderId } = await publisher.writePlaceholder(
        { mac: BOOT_NIC_MAC, ipmi_mac: BMC_MAC },
        { buildarch: 'x86_64', zoneId: ZONE_ID },
      );
      prisma.device.findUnique.mockResolvedValueOnce(commissioningRow());

      await publisher.writeForDevice(NEW_DEVICE_ID, { supersedePlaceholders: true });

      expect(zctrlResolves()).toBe(NEW_DEVICE_ID);
      expect(store.has(`device:${placeholderId}:device_record`)).toBe(false);
      expect([...store.values()]).not.toContain(placeholderId);
    });

    it('leaves a pointer a real device owns untouched', async () => {
      const serialKey = deviceLookup('serial', SERIAL);
      store.set(serialKey, OTHER_DEVICE_ID);
      store.set(
        `device:${OTHER_DEVICE_ID}:device_record`,
        JSON.stringify({ status: 'ok', value: { id: OTHER_DEVICE_ID, is_placeholder: false } }),
      );
      prisma.device.findUnique.mockResolvedValueOnce(commissioningRow());
      prisma.device.findMany.mockResolvedValueOnce([decommissionedIncarnation]);

      await publisher.writeForDevice(NEW_DEVICE_ID, { supersedePlaceholders: true });

      expect(store.get(serialKey)).toBe(OTHER_DEVICE_ID);
      expect(store.has(`device:${OTHER_DEVICE_ID}:device_record`)).toBe(true);
      expect(atomWriter.deleteKeysIfValue).not.toHaveBeenCalled();
    });

    it('leaves the pointers of an owner with no device_record untouched', async () => {
      const macKey = deviceLookup('mac', BOOT_NIC_MAC);
      store.set(macKey, OTHER_DEVICE_ID);
      prisma.device.findUnique.mockResolvedValueOnce(commissioningRow());
      prisma.device.findMany.mockResolvedValueOnce([decommissionedIncarnation]);

      await publisher.writeForDevice(NEW_DEVICE_ID, { supersedePlaceholders: true });

      expect(store.get(macKey)).toBe(OTHER_DEVICE_ID);
      expect(atomWriter.deleteKeysIfValue).not.toHaveBeenCalled();
    });

    it('still publishes when a pointer owner record is unreadable', async () => {
      store.set(deviceLookup('mac', BOOT_NIC_MAC), OTHER_DEVICE_ID);
      atomWriter.readAtom.mockRejectedValueOnce(new Error('Atom envelope schema mismatch'));
      prisma.device.findUnique.mockResolvedValueOnce(commissioningRow());
      prisma.device.findMany.mockResolvedValueOnce([decommissionedIncarnation]);

      const result = await publisher.writeForDevice(NEW_DEVICE_ID, { supersedePlaceholders: true });

      expect(result).toEqual({ written: true });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Could not retire placeholder ${OTHER_DEVICE_ID}`),
      );
    });

    it('still publishes when the predecessor query fails', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(commissioningRow());
      prisma.device.findMany.mockRejectedValueOnce(new Error('Predecessor query timed out'));

      const result = await publisher.writeForDevice(NEW_DEVICE_ID, { supersedePlaceholders: true });

      expect(result).toEqual({ written: true });
      expect(atomWriter.readStrings).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('skipping placeholder retirement'));
    });

    it('still publishes when the pointer-owner read fails', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(commissioningRow());
      prisma.device.findMany.mockResolvedValueOnce([decommissionedIncarnation]);
      atomWriter.readStrings.mockRejectedValueOnce(new Error('MGET connection reset'));

      const result = await publisher.writeForDevice(NEW_DEVICE_ID, { supersedePlaceholders: true });

      expect(result).toEqual({ written: true });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('skipping placeholder retirement'));
    });

    it('is opt-in: a plain publish reads no other device', async () => {
      prisma.device.findUnique.mockResolvedValueOnce(commissioningRow());

      await publisher.writeForDevice(NEW_DEVICE_ID);

      expect(prisma.device.findMany).not.toHaveBeenCalled();
      expect(atomWriter.readStrings).not.toHaveBeenCalled();
    });
  });
});
