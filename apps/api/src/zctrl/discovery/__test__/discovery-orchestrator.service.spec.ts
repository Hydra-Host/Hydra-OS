import type { ConfigService } from '@nestjs/config';
import type { Device } from '@repo/database';
import {
  DeviceRole,
  EgressType,
  JobType,
  LifecycleJobPhase,
  ServerLifecycleStatus,
  TeeCapability,
  ZoneEastWestNetworkType,
  ZoneNetworkType,
} from '@repo/database';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import type { PrismaClient } from 'src/prisma/prisma.client';
import { OPEN_COMMISSION_JOB_STATUSES } from 'src/utils/settle-commission-job';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { COLLECTOR_HANDLERS } from '../collectors';
import { CollectorRegistry } from '../collectors/collector.registry';
import type { CollectorContext, CollectorHandler, DeviceMutation } from '../collectors/collector.types';
import { COMPOSERS } from '../composers';
import { ComposerRegistry } from '../composers/composer.registry';
import type { Composer } from '../composers/composer.types';
import type { DiscoveryEventsService } from '../discovery-events.service';
import { DiscoveryOrchestratorService } from '../discovery-orchestrator.service';
import type { DiscoveryRunIssueRecorder } from '../discovery-run-issue.recorder';
import type { DiscoveryS3UploadService } from '../discovery-s3-upload.service';
import { DiscoveryEvent } from '../discovery.events';

const fakeLogger: any = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const fakeDevice = { id: 'dev-uuid-1', teeEnabled: false, role: null, jobs: [] } as unknown as Device;

interface Harness {
  orchestrator: DiscoveryOrchestratorService;
  prisma: {
    device: { findUnique: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
    discoveryRun: { create: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
    discoveryRunIssue: { create: ReturnType<typeof vi.fn>; groupBy: ReturnType<typeof vi.fn> };
    $transaction: ReturnType<typeof vi.fn>;
  };
  s3: { uploadCollectorPayload: ReturnType<typeof vi.fn> };
  events: DiscoveryEventsService;
  eventEmit: ReturnType<typeof vi.fn>;
  recorder: DiscoveryRunIssueRecorder;
  recorderRecord: ReturnType<typeof vi.fn>;
  registry: CollectorRegistry;
  composerRegistry: ComposerRegistry;
  lastTx: { current: { interface: { create: ReturnType<typeof vi.fn> } } | null };
}

const makeHarness = ({
  deviceFound = true,
  transactionThrows = false,
  serverUpdateCount = 1,
  issuesBySeverity = [],
  interfaceFindFirst = vi.fn().mockResolvedValue(null),
  txDevice = null,
  networkRowsMode,
}: {
  deviceFound?: boolean;
  transactionThrows?: boolean;
  serverUpdateCount?: number;
  issuesBySeverity?: Array<{ severity: 'INFO' | 'WARN' | 'ERROR'; _count: { _all: number } }>;
  interfaceFindFirst?: ReturnType<typeof vi.fn>;
  txDevice?: { deviceModelId: string | null } | null;
  networkRowsMode?: string;
} = {}): Harness => {
  const lastTx: Harness['lastTx'] = { current: null };
  const deviceUpdate = vi.fn().mockResolvedValue(fakeDevice);
  let interfaceSeq = 0;
  const prisma = {
    device: {
      findUnique: vi.fn().mockResolvedValue(deviceFound ? fakeDevice : null),
      update: deviceUpdate,
    },
    discoveryRun: {
      create: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
    },
    discoveryRunIssue: {
      create: vi.fn().mockResolvedValue({}),
      groupBy: vi.fn().mockResolvedValue(issuesBySeverity),
    },
    $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
      if (transactionThrows) throw new Error('commit failed');
      const tx = {
        device: { update: deviceUpdate, findUnique: vi.fn().mockResolvedValue(txDevice) },
        $queryRaw: vi.fn().mockResolvedValue([]),
        manufacturer: {
          createManyAndReturn: vi.fn().mockResolvedValue([{ id: 'manufacturer-1', name: 'Supermicro' }]),
        },
        deviceModel: { createManyAndReturn: vi.fn().mockResolvedValue([{ id: 'model-1' }]) },
        server: {
          updateMany: vi.fn().mockResolvedValue({ count: serverUpdateCount }),
        },
        gpu: { upsert: vi.fn() },
        cpu: { upsert: vi.fn() },
        storageDrive: { upsert: vi.fn() },
        memoryConfig: { upsert: vi.fn() },
        interface: {
          findFirst: interfaceFindFirst,
          update: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id })),
          create: vi.fn(async () => ({ id: `iface-${++interfaceSeq}` })),
        },
        deviceFirmware: { upsert: vi.fn() },
        pciDevice: { upsert: vi.fn() },
        uefiBootEntry: { upsert: vi.fn() },
        nvlinkEdge: { upsert: vi.fn() },
        deviceSolConfig: { upsert: vi.fn() },
      };
      lastTx.current = tx;
      return cb(tx);
    }),
  };

  const s3 = { uploadCollectorPayload: vi.fn().mockResolvedValue(true) };
  const eventEmit = vi.fn();
  const events = { emit: eventEmit } as unknown as DiscoveryEventsService;
  const recorderRecord = vi.fn().mockResolvedValue(undefined);
  const recorder = {
    record: recorderRecord,
    recordMany: vi.fn(async (xs: unknown[]) => {
      for (const x of xs) await recorderRecord(x);
    }),
  } as unknown as DiscoveryRunIssueRecorder;

  const registry = new CollectorRegistry();
  const composerRegistry = new ComposerRegistry();

  const orchestrator = new DiscoveryOrchestratorService(
    prisma as unknown as PrismaClient,
    registry,
    composerRegistry,
    s3 as unknown as DiscoveryS3UploadService,
    events,
    recorder,
    fakeLogger,
    createDeviceTelemetrySyncMock(),
    { get: vi.fn().mockReturnValue(networkRowsMode) } as unknown as ConfigService,
  );

  return { orchestrator, prisma, s3, events, eventEmit, recorder, recorderRecord, registry, composerRegistry, lastTx };
};

const okHandler = (
  name: string,
  deviceUpdate?: Partial<DeviceMutation['deviceUpdate']>,
): CollectorHandler<unknown> => ({
  name: name as any,

  schema: z.unknown() as any,
  handle: vi.fn(async () => ({ deviceUpdate })),
});

describe('DiscoveryOrchestratorService', () => {
  beforeEach(() => {
    fakeLogger.log.mockClear();
    fakeLogger.warn.mockClear();
    fakeLogger.error.mockClear();
  });

  it('returns early with a warning when the Device does not exist', async () => {
    const { orchestrator, prisma } = makeHarness({ deviceFound: false });

    await orchestrator.runDiscovery({
      deviceId: 'missing-uuid',
      zonePrefix: 'zp',
      jobId: 'job-1',
      bundle: { architecture: { machine: 'x86_64' } },
      collectorCount: 1,
    });

    expect(prisma.discoveryRun.create).not.toHaveBeenCalled();
    expect(fakeLogger.warn).toHaveBeenCalledWith(expect.stringMatching(/unknown device id/i), 'job-1');
  });

  describe('zone east-west type in the collector context', () => {
    const captureCtx = async (
      zone: { eastWestNetworkType: ZoneEastWestNetworkType | null; defaultEgressType?: EgressType } | null,
    ) => {
      const { orchestrator, prisma, registry } = makeHarness();
      prisma.device.findUnique.mockResolvedValue({ ...fakeDevice, zone });
      let captured: CollectorContext | undefined;
      registry.register({
        name: 'architecture',
        schema: z.unknown() as any,
        handle: vi.fn(async (_input: unknown, ctx: CollectorContext) => {
          captured = ctx;
          return {};
        }),
      });
      await orchestrator.runDiscovery({
        deviceId: 'dev-uuid-1',
        zonePrefix: 'zp',
        jobId: 'job-1',
        bundle: { architecture: {} },
        collectorCount: 1,
      });
      return captured;
    };

    it('passes the device zone east-west type to handlers', async () => {
      const ctx = await captureCtx({ eastWestNetworkType: ZoneEastWestNetworkType.INFINIBAND });

      expect(ctx?.zoneEastWestNetworkType).toBe(ZoneEastWestNetworkType.INFINIBAND);
      expect(ctx?.device).not.toHaveProperty('zone');
    });

    it('selects the zone east-west type with the device', async () => {
      const { orchestrator, prisma, registry } = makeHarness();
      prisma.device.findUnique.mockResolvedValue({ ...fakeDevice, zone: null });
      registry.register(okHandler('architecture'));

      await orchestrator.runDiscovery({
        deviceId: 'dev-uuid-1',
        zonePrefix: 'zp',
        jobId: 'job-1',
        bundle: { architecture: {} },
        collectorCount: 1,
      });

      expect(prisma.device.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            zone: { select: { networkType: true, eastWestNetworkType: true, defaultEgressType: true } },
            jobs: {
              where: { jobType: JobType.Commission, status: { in: OPEN_COMMISSION_JOB_STATUSES } },
              select: { id: true },
              take: 1,
            },
          }),
        }),
      );
    });

    it('passes null when the device has no zone', async () => {
      const ctx = await captureCtx(null);

      expect(ctx?.zoneEastWestNetworkType).toBeNull();
      expect(ctx?.zoneDefaultEgressType).toBeNull();
    });

    it('passes the zone default egress type so composers can gate shared-NAT mappings', async () => {
      const ctx = await captureCtx({ eastWestNetworkType: null, defaultEgressType: EgressType.Private });

      expect(ctx?.zoneDefaultEgressType).toBe(EgressType.Private);
    });
  });

  it('creates a DiscoveryRun row, uploads every collector to S3, and emits RunStarted', async () => {
    const { orchestrator, prisma, s3, eventEmit, registry } = makeHarness();
    registry.register(okHandler('architecture', { architecture: 'x86_64' }));

    await orchestrator.runDiscovery({
      deviceId: 'dev-uuid-1',
      zonePrefix: 'zp',
      jobId: 'job-1',
      bundle: { architecture: { machine: 'x86_64' }, unknown_collector: { foo: 1 } },
      collectorCount: 2,
    });

    expect(prisma.discoveryRun.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          deviceId: 'dev-uuid-1',
          status: 'STARTED',
          jobId: 'job-1',
          zonePrefix: 'zp',
          collectorsExpected: 2,
          collectorsReceived: 2,
        }),
      }),
    );
    expect(s3.uploadCollectorPayload).toHaveBeenCalledTimes(2);
    expect(eventEmit).toHaveBeenCalledWith(DiscoveryEvent.RunStarted, expect.any(Object));
  });

  it('records a WARN INTERFACE_MAC_CLASH issue when two unrelated interface names report one MAC', async () => {
    const interfaceFindFirst = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'iface-1', name: 'bond0' });
    const { orchestrator, recorderRecord, registry } = makeHarness({ interfaceFindFirst });
    registry.register({
      name: 'ghw_net',
      schema: z.unknown(),
      handle: vi.fn(async () => ({
        upserts: {
          interfaces: [
            { name: 'bond0', macAddress: 'aa:bb:cc:dd:ee:01' },
            { name: 'eth0', macAddress: 'aa:bb:cc:dd:ee:01' },
          ],
        },
      })),
    });

    await orchestrator.runDiscovery({
      deviceId: 'dev-uuid-1',
      zonePrefix: 'zp',
      jobId: 'j',
      bundle: { ghw_net: {} },
      collectorCount: 1,
    });

    expect(recorderRecord).toHaveBeenCalledWith({
      runId: expect.any(String),
      deviceId: 'dev-uuid-1',
      phase: 'COMMIT',
      code: 'INTERFACE_MAC_CLASH',
      severity: 'WARN',
      detail: { owner: 'bond0', twin: 'eth0', macAddress: 'aa:bb:cc:dd:ee:01' },
    });
  });

  describe('network rows outside commissioning', () => {
    const run = async (
      networkRowsMode: string | undefined,
      device: Record<string, unknown>,
    ) => {
      const harness = makeHarness({ networkRowsMode });
      harness.prisma.device.findUnique.mockResolvedValue({ ...fakeDevice, ...device });
      harness.registry.register({
        name: 'ghw_net',
        schema: z.unknown(),
        handle: vi.fn(async () => ({ upserts: { interfaces: [{ name: 'eth9', macAddress: 'aa:bb:cc:dd:ee:09' }] } })),
      });
      await harness.orchestrator.runDiscovery({
        deviceId: 'dev-uuid-1',
        zonePrefix: 'zp',
        jobId: 'j',
        bundle: { ghw_net: {} },
        collectorCount: 1,
      });
      return harness;
    };
    const heldCalls = (harness: Harness) =>
      harness.recorderRecord.mock.calls.filter(([arg]) => arg.code === 'NETWORK_ROW_HELD');

    it('enforce: holds network rows for a device with a role and no open commission job', async () => {
      const harness = await run('enforce', { role: DeviceRole.Server });

      expect(harness.lastTx.current!.interface.create).not.toHaveBeenCalled();
      expect(heldCalls(harness)).toHaveLength(1);
      expect(harness.recorderRecord).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'NETWORK_ROW_HELD', phase: 'COMMIT', severity: 'WARN', collector: 'ip_a' }),
      );
    });

    it('observe: applies network rows for that device and records WOULD REFUSE', async () => {
      const harness = await run(undefined, { role: DeviceRole.Server });

      expect(harness.lastTx.current!.interface.create).toHaveBeenCalledTimes(1);
      expect(heldCalls(harness)).toHaveLength(1);
      expect(harness.recorderRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'NETWORK_ROW_HELD',
          severity: 'INFO',
          detail: expect.stringContaining('WOULD REFUSE'),
        }),
      );
    });

    it('applies network rows for a device with no role', async () => {
      const harness = await run('enforce', { role: null });

      expect(harness.lastTx.current!.interface.create).toHaveBeenCalledTimes(1);
      expect(heldCalls(harness)).toHaveLength(0);
    });

    it('applies network rows for a device with an open commission job', async () => {
      const harness = await run('enforce', { role: DeviceRole.Server, jobs: [{ id: 'job-1' }] });

      expect(harness.lastTx.current!.interface.create).toHaveBeenCalledTimes(1);
      expect(heldCalls(harness)).toHaveLength(0);
    });

    it('fails construction on an unknown mode', () => {
      expect(() => makeHarness({ networkRowsMode: 'strict' })).toThrow(/HYDRAOS_DISCOVERY_NETWORK_ROWS_MODE/);
    });
  });

  // a vpc zone seeds interfaces and addresses, so a discovery report must never rewrite them
  describe('vpc zone', () => {
    const run = async (networkType: ZoneNetworkType) => {
      const harness = makeHarness();
      harness.prisma.device.findUnique.mockResolvedValue({ ...fakeDevice, zone: { networkType } });
      const handlers = ['ghw_net', 'ip_a', 'ib_data', 'lldp', 'architecture'].map((name) => ({
        ...okHandler(name),
        vpcSkip: ['ghw_net', 'ip_a', 'lldp'].includes(name),
      }));
      for (const handler of handlers) harness.registry.register(handler);
      const composers: Composer[] = ['network-ip', 'ipmi-interface', 'tee'].map((name) => ({
        name,
        vpcSkip: name !== 'tee',
        compose: vi.fn(async () => ({})),
      }));
      for (const composer of composers) harness.composerRegistry.register(composer);

      await harness.orchestrator.runDiscovery({
        deviceId: 'dev-uuid-1',
        zonePrefix: 'zp',
        jobId: 'j',
        bundle: { ghw_net: {}, ip_a: {}, ib_data: {}, lldp: {}, architecture: {} },
        collectorCount: 5,
      });

      const ran = (mocks: Array<{ name: string }>, fn: 'handle' | 'compose') =>
        mocks.filter((mock) => vi.mocked((mock as any)[fn]).mock.calls.length > 0).map((mock) => mock.name);
      return { ...harness, handled: ran(handlers, 'handle'), composed: ran(composers, 'compose') };
    };

    it('runs only the collectors and composers that leave interfaces and addresses alone', async () => {
      const { handled, composed, s3 } = await run(ZoneNetworkType.VPC);

      // ib_data keeps running: the ufm partitions need the port GUIDs it keeps current
      expect(handled).toEqual(['ib_data', 'architecture']);
      expect(composed).toEqual(['tee']);
      expect(s3.uploadCollectorPayload).toHaveBeenCalledTimes(5);
    });

    it('records each skip as VPC_ZONE and finalises PARTIAL', async () => {
      const { recorderRecord, prisma } = await run(ZoneNetworkType.VPC);

      const skipped = recorderRecord.mock.calls
        .map(([issue]) => issue)
        .filter((issue) => issue.code === 'VPC_ZONE')
        .map((issue) => issue.collector ?? issue.composer);
      expect(skipped).toEqual(['ghw_net', 'ip_a', 'lldp', 'network-ip', 'ipmi-interface']);
      const updateCalls = prisma.discoveryRun.update.mock.calls;
      expect(updateCalls[updateCalls.length - 1][0]).toMatchObject({
        data: { status: 'PARTIAL', collectorsSkipped: ['ghw_net', 'ip_a', 'lldp'] },
      });
    });

    // ib_data must stay unflagged: the ufm partitions need the port GUIDs it keeps current
    it('flags exactly the collectors and composers that write seeded interfaces and addresses', () => {
      const flagged = (units: Array<new () => { name: string; vpcSkip?: boolean }>) =>
        units
          .map((Unit) => new Unit())
          .filter((unit) => unit.vpcSkip)
          .map((unit) => unit.name);

      expect(flagged(COLLECTOR_HANDLERS).sort()).toEqual(['ghw_net', 'ip_a', 'lldp']);
      expect(flagged(COMPOSERS).sort()).toEqual(['ipmi-interface', 'network-ip']);
    });

    it('skips nothing in a flat zone', async () => {
      const { handled, composed, recorderRecord } = await run(ZoneNetworkType.FLAT);

      expect(handled).toEqual(['ghw_net', 'ip_a', 'ib_data', 'lldp', 'architecture']);
      expect(composed).toEqual(['network-ip', 'ipmi-interface', 'tee']);
      expect(recorderRecord).not.toHaveBeenCalledWith(expect.objectContaining({ code: 'VPC_ZONE' }));
    });
  });

  it('marks unknown collectors NO_HANDLER but still uploads them', async () => {
    const { orchestrator, s3, recorderRecord } = makeHarness();

    await orchestrator.runDiscovery({
      deviceId: 'dev-uuid-1',
      zonePrefix: 'zp',
      jobId: 'j',
      bundle: { something_weird: { x: 1 } },
      collectorCount: 1,
    });

    expect(s3.uploadCollectorPayload).toHaveBeenCalledWith('dev-uuid-1', expect.any(String), 'something_weird', {
      x: 1,
    });
    expect(recorderRecord).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'NO_HANDLER', collector: 'something_weird' }),
    );
  });

  it('finalises SUCCEEDED when all handlers apply cleanly and no issues', async () => {
    const { orchestrator, prisma, eventEmit, registry } = makeHarness();
    registry.register(okHandler('architecture', { architecture: 'x86_64' }));

    await orchestrator.runDiscovery({
      deviceId: 'dev-uuid-1',
      zonePrefix: 'zp',
      jobId: 'j',
      bundle: { architecture: { machine: 'x86_64' } },
      collectorCount: 1,
    });

    expect(prisma.discoveryRun.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'SUCCEEDED' }) }),
    );
    expect(eventEmit).toHaveBeenCalledWith(DiscoveryEvent.RunCompleted, expect.any(Object));
  });

  it('finalises PARTIAL when at least one collector is skipped', async () => {
    const { orchestrator, prisma, registry } = makeHarness();
    registry.register(okHandler('architecture', { architecture: 'x86_64' }));

    await orchestrator.runDiscovery({
      deviceId: 'dev-uuid-1',
      zonePrefix: 'zp',
      jobId: 'j',
      bundle: { architecture: { machine: 'x86_64' }, unhandled: {} },
      collectorCount: 2,
    });

    const updateCalls = prisma.discoveryRun.update.mock.calls;
    expect(updateCalls[updateCalls.length - 1][0]).toMatchObject({ data: { status: 'PARTIAL' } });
  });

  it('records HANDLER_THREW and emits CollectorFailed when a handler throws', async () => {
    const { orchestrator, recorderRecord, eventEmit, registry } = makeHarness();
    const throwing: CollectorHandler<unknown> = {
      name: 'architecture',

      schema: z.unknown() as any,
      handle: vi.fn(async () => {
        throw new Error('boom');
      }),
    };
    registry.register(throwing);

    await orchestrator.runDiscovery({
      deviceId: 'dev-uuid-1',
      zonePrefix: 'zp',
      jobId: 'j',
      bundle: { architecture: {} },
      collectorCount: 1,
    });

    expect(recorderRecord).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'HANDLER_THREW', severity: 'ERROR', collector: 'architecture' }),
    );
    expect(eventEmit).toHaveBeenCalledWith(
      DiscoveryEvent.CollectorFailed,
      expect.objectContaining({ collector: 'architecture' }),
    );
  });

  it('records PARSE_FAILED and emits CollectorInvalid when schema rejects', async () => {
    const { orchestrator, recorderRecord, eventEmit, registry } = makeHarness();
    registry.register({
      name: 'architecture',

      schema: z.object({ machine: z.string().min(1) }) as any,
      handle: vi.fn(),
    });

    await orchestrator.runDiscovery({
      deviceId: 'dev-uuid-1',
      zonePrefix: 'zp',
      jobId: 'j',
      bundle: { architecture: { machine: '' } },
      collectorCount: 1,
    });

    expect(recorderRecord).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'PARSE_FAILED', severity: 'WARN', collector: 'architecture' }),
    );
    expect(eventEmit).toHaveBeenCalledWith(
      DiscoveryEvent.CollectorInvalid,
      expect.objectContaining({ collector: 'architecture' }),
    );
  });

  it('runs composers after handlers and emits ComposerApplied', async () => {
    const { orchestrator, eventEmit, registry, composerRegistry } = makeHarness();
    registry.register(okHandler('architecture', { architecture: 'x86_64' }));
    const composer: Composer = {
      name: 'tee',
      compose: vi.fn(async () => ({ serverUpdate: { teeCapable: TeeCapability.TRUE } })),
    };
    composerRegistry.register(composer);

    await orchestrator.runDiscovery({
      deviceId: 'dev-uuid-1',
      zonePrefix: 'zp',
      jobId: 'j',
      bundle: { architecture: { machine: 'x86_64' } },
      collectorCount: 1,
    });

    expect(composer.compose).toHaveBeenCalled();
    expect(eventEmit).toHaveBeenCalledWith(
      DiscoveryEvent.ComposerApplied,
      expect.objectContaining({ composer: 'tee' }),
    );
  });

  it('records a SERVER_ROW_ABSENT issue when serverUpdate is skipped (no Server row)', async () => {
    const { orchestrator, recorderRecord, registry, composerRegistry } = makeHarness({ serverUpdateCount: 0 });
    registry.register(okHandler('architecture', { architecture: 'x86_64' }));
    composerRegistry.register({
      name: 'tee',
      compose: vi.fn(async () => ({ serverUpdate: { teeCapable: TeeCapability.TRUE } })),
    });

    await orchestrator.runDiscovery({
      deviceId: 'dev-uuid-1',
      zonePrefix: 'zp',
      jobId: 'j',
      bundle: { architecture: { machine: 'x86_64' } },
      collectorCount: 1,
    });

    expect(recorderRecord).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'COMMIT', code: 'SERVER_ROW_ABSENT', severity: 'INFO' }),
    );
  });

  it('records a catalog row discovery adds under ghw_product, not the ib_data default of the interface issues', async () => {
    const { orchestrator, recorderRecord, registry } = makeHarness({ txDevice: { deviceModelId: null } });
    registry.register({
      ...okHandler('ghw_product'),
      handle: vi.fn(async () => ({ deviceModel: { manufacturer: 'Supermicro', model: 'SYS-222GS-NB3OT-ALC' } })),
    });

    await orchestrator.runDiscovery({
      deviceId: 'dev-uuid-1',
      zonePrefix: 'zp',
      jobId: 'j',
      bundle: { ghw_product: {} },
      collectorCount: 1,
    });

    expect(recorderRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'COMMIT',
        collector: 'ghw_product',
        code: 'MANUFACTURER_CREATED',
        severity: 'INFO',
      }),
    );
    expect(recorderRecord).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'COMMIT', collector: 'ghw_product', code: 'DEVICE_MODEL_CREATED' }),
    );
  });

  it('emits RunCompleted with the run server mutation', async () => {
    const { orchestrator, eventEmit, registry, composerRegistry } = makeHarness({ serverUpdateCount: 0 });
    registry.register(okHandler('architecture', { architecture: 'x86_64' }));
    composerRegistry.register({
      name: 'tee',
      compose: vi.fn(async () => ({ serverUpdate: { teeCapable: TeeCapability.TRUE } })),
    });

    await orchestrator.runDiscovery({
      deviceId: 'dev-uuid-1',
      zonePrefix: 'zp',
      jobId: 'j',
      bundle: { architecture: { machine: 'x86_64' } },
      collectorCount: 1,
    });

    expect(eventEmit).toHaveBeenCalledWith(
      DiscoveryEvent.RunCompleted,
      expect.objectContaining({ serverUpdate: { teeCapable: TeeCapability.TRUE } }),
    );
  });

  it('finalises SUCCEEDED when the only recorded issues are INFO severity', async () => {
    const { orchestrator, prisma, eventEmit, registry } = makeHarness({
      issuesBySeverity: [{ severity: 'INFO', _count: { _all: 2 } }],
    });
    registry.register(okHandler('architecture', { architecture: 'x86_64' }));

    await orchestrator.runDiscovery({
      deviceId: 'dev-uuid-1',
      zonePrefix: 'zp',
      jobId: 'j',
      bundle: { architecture: { machine: 'x86_64' } },
      collectorCount: 1,
    });

    const updateCalls = prisma.discoveryRun.update.mock.calls;
    expect(updateCalls[updateCalls.length - 1][0]).toMatchObject({ data: { status: 'SUCCEEDED' } });
    expect(eventEmit).toHaveBeenCalledWith(DiscoveryEvent.RunCompleted, expect.objectContaining({ issueCount: 2 }));
  });

  it('finalises PARTIAL when a WARN/ERROR issue exists with no skipped collectors', async () => {
    const { orchestrator, prisma, registry } = makeHarness({
      issuesBySeverity: [
        { severity: 'INFO', _count: { _all: 1 } },
        { severity: 'ERROR', _count: { _all: 1 } },
      ],
    });
    registry.register(okHandler('architecture', { architecture: 'x86_64' }));

    await orchestrator.runDiscovery({
      deviceId: 'dev-uuid-1',
      zonePrefix: 'zp',
      jobId: 'j',
      bundle: { architecture: { machine: 'x86_64' } },
      collectorCount: 1,
    });

    const updateCalls = prisma.discoveryRun.update.mock.calls;
    expect(updateCalls[updateCalls.length - 1][0]).toMatchObject({ data: { status: 'PARTIAL' } });
  });

  it('finalises FAILED + emits RunFailed when the commit transaction throws', async () => {
    const { orchestrator, prisma, eventEmit, recorderRecord, registry } = makeHarness({
      transactionThrows: true,
    });
    registry.register(okHandler('architecture', { architecture: 'x86_64' }));

    await expect(
      orchestrator.runDiscovery({
        deviceId: 'dev-uuid-1',
        zonePrefix: 'zp',
        jobId: 'j',
        bundle: { architecture: { machine: 'x86_64' } },
        collectorCount: 1,
      }),
    ).rejects.toThrow(/commit failed/);

    expect(recorderRecord).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'COMMIT_FAILED', severity: 'ERROR', phase: 'COMMIT' }),
    );
    const updateCalls = prisma.discoveryRun.update.mock.calls;
    expect(updateCalls[updateCalls.length - 1][0]).toMatchObject({ data: { status: 'FAILED' } });
    expect(eventEmit).toHaveBeenCalledWith(DiscoveryEvent.RunFailed, expect.objectContaining({ phase: 'commit' }));
  });

  it('forwards jobId into applyMutations so an unrented OFFLINE server resets while excluding its own InventoryCollection job', async () => {
    const { orchestrator, prisma, composerRegistry } = makeHarness();
    const offlineDevice = {
      ...fakeDevice,
      server: { id: 'srv-1', lifecycleStatus: ServerLifecycleStatus.OFFLINE },
    };
    prisma.device.findUnique.mockResolvedValue(offlineDevice);

    const lifecycleJobFindFirst = vi.fn().mockResolvedValue(null);
    const deploymentFindFirst = vi.fn().mockResolvedValue(null);
    const jobFindFirst = vi.fn().mockResolvedValue(null);
    const serverUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
          const sql = strings.join('?');
          if (sql.includes('FROM "Device"')) return [{ id: 'dev-uuid-1' }];
          if (sql.includes('FROM "Server"')) return [{ id: 'srv-1', lifecycleStatus: ServerLifecycleStatus.OFFLINE }];
          return [];
        }),
        device: { update: vi.fn(), findUnique: vi.fn().mockResolvedValue(null) },
        server: { updateMany: serverUpdateMany },
        deployment: { findFirst: deploymentFindFirst },
        lifecycleJob: { findFirst: lifecycleJobFindFirst },
        job: { findFirst: jobFindFirst },
      }),
    );

    const lifecycleComposer = COMPOSERS.find((C) => C.name === 'LifecycleComposer');
    expect(lifecycleComposer).toBeDefined();
    composerRegistry.register(new lifecycleComposer!());

    await orchestrator.runDiscovery({
      deviceId: 'dev-uuid-1',
      zonePrefix: 'zp',
      jobId: 'plan-ic-99',
      bundle: {},
      collectorCount: 0,
    });

    expect(lifecycleJobFindFirst).toHaveBeenCalledWith({
      where: {
        deviceId: 'dev-uuid-1',
        phase: { notIn: [LifecycleJobPhase.COMPLETED, LifecycleJobPhase.FAILED, LifecycleJobPhase.ABORTED] },
        NOT: { id: 'plan-ic-99', jobType: JobType.InventoryCollection },
      },
      select: { id: true, jobType: true, phase: true },
    });
    expect(serverUpdateMany).toHaveBeenCalledWith({
      where: {
        deviceId: 'dev-uuid-1',
        lifecycleStatus: {
          in: [ServerLifecycleStatus.DEPROVISIONING, ServerLifecycleStatus.INVENTORY, ServerLifecycleStatus.OFFLINE],
        },
      },
      data: { lifecycleStatus: ServerLifecycleStatus.INVENTORY },
    });
  });
});
