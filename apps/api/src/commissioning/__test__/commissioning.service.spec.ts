import { BadRequestException, ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { CommissioningDeviceInput } from '@repo/api-client';
import {
  DeviceRole,
  DeviceStatus,
  InterfaceType,
  JobStatus,
  JobType,
  LifecycleJobPhase,
  Prisma,
  RequestSource,
  ServerLifecycleStatus,
} from '@repo/database';
import { LifecycleJobRecord } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { SCAN_STEP_FAILED_MESSAGE } from 'src/zctrl/lifecycle/network-scan.messages';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretStorageUnavailableError } from '../../device-secret/device-secret.service';
import { CommissioningService, OperatorCommissioningService } from '../commissioning.service';
import { DiscoveryPendingReader } from '../discovery-pending.reader';

const ZONE_ID = '550e8400-e29b-41d4-a716-446655440000';
const ORG_ID = 'org-1';
const USER_ID = 'user-1';
const DEVICE_ID = 'device-uuid-1';
const TAG_ID = 'tag-uuid-1';
const SESSION_ID = 'scan-session-test';
const ENRICH_JOB_ID = '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

const KNOWN_MAC = 'AA:BB:CC:DD:EE:01';
const NEW_MAC = 'AA:BB:CC:DD:EE:02';

function enrichmentJob(
  overrides: { zoneId?: string; jobType?: JobType; createdAt?: Date; phase?: LifecycleJobPhase; error?: string } = {},
): LifecycleJobRecord {
  return LifecycleJobRecord.build({
    id: ENRICH_JOB_ID,
    jobType: overrides.jobType ?? JobType.Enrichment,
    phase: overrides.phase ?? LifecycleJobPhase.DISPATCHED,
    deviceId: null,
    deploymentId: null,
    organizationId: null,
    performedBy: null,
    source: RequestSource.SYSTEM,
    payload: { source: 'manual', zoneId: overrides.zoneId ?? ZONE_ID },
    error: overrides.error ?? null,
    createdAt: overrides.createdAt ?? new Date(),
  });
}

type IfaceRow = { macAddress: string; device: { role: string | null; server: { lifecycleStatus: string } | null } };
type IpRow = { address: string; deviceRole: string | null; lifecycleStatus: string | null };

type ScanPlan = {
  status: 'pending' | 'complete' | 'failed' | 'expired';
  result?: unknown;
  error?: string;
  startedAtMs?: number;
  runningAtMs?: number;
  deadlineAtMs?: number;
  budgetMs?: number;
  completedAtMs?: number;
};

function makeService(overrides: {
  scanResults: Record<string, unknown>;
  interfaces?: IfaceRow[];
  ipRows?: IpRow[];
  plans?: ScanPlan[];
  sessionStartedAtMs?: number;
}) {
  const plans = overrides.plans ?? [{ status: 'complete' as const, result: { scanResults: overrides.scanResults } }];
  const planIds = plans.map((_, i) => `p${i}`);
  const pollByPlan = new Map(planIds.map((id, i) => [id, plans[i]]));

  const redis = {
    get: vi.fn(async (key: string) =>
      key.startsWith('commissioning:scan-session:')
        ? JSON.stringify({
            zoneId: ZONE_ID,
            planIds,
            subnets: planIds.map((_, i) => `10.0.${i}.0/24`),
            startedAtMs: overrides.sessionStartedAtMs,
          })
        : null,
    ),
    scan: vi.fn(async () => ['0', []] as [string, string[]]),
    pipeline: vi.fn(() => ({ hgetall: vi.fn(), exec: vi.fn(async () => []) })),
  };

  const zctrlNetworkScanService = {
    getScanResult: vi.fn(async (planId: string) => pollByPlan.get(planId)),
  };

  const prisma = {
    zone: {
      findFirst: vi.fn(async () => ({ id: ZONE_ID, organizationId: ORG_ID })),
      findUnique: vi.fn(async () => ({ id: ZONE_ID, organizationId: ORG_ID, deletedAt: null })),
    },
    interface: { findMany: vi.fn(async () => overrides.interfaces ?? []) },
    $queryRaw: vi.fn(async () => overrides.ipRows ?? []),
  };

  const contextService = { organizationId: ORG_ID, requirePermission: vi.fn() };
  const eventEmitter = { emit: vi.fn() };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };

  const service = new CommissioningService(
    redis as never,
    zctrlNetworkScanService as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    prisma as never,
    contextService as never,
    eventEmitter as never,
    {} as never,
    {} as never,
    {} as never,
    logger as never,
    new DiscoveryPendingReader(redis as never, logger as never),
    createDeviceTelemetrySyncMock(),
    { recordPlanCancelled: vi.fn(async () => true) },
  );

  return { service, contextService };
}

function scanResults(devices: Record<string, { mac: string; ipmi: boolean; redfish: boolean }>) {
  return { results: { '10.0.0.0/24': { errored: false, results: devices } } };
}

describe('CommissioningService scan interpretation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('excludes MACs already on a live commissioned (role!=null) device, returns the rest as Detected', async () => {
    const { service } = makeService({
      scanResults: scanResults({
        '10.0.0.10': { mac: KNOWN_MAC, ipmi: true, redfish: false },
        '10.0.0.11': { mac: NEW_MAC, ipmi: true, redfish: true },
      }),
      interfaces: [{ macAddress: KNOWN_MAC, device: { role: 'Server', server: { lifecycleStatus: 'INVENTORY' } } }],
    });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result.status).toBe('complete');
    expect(result.result?.devices).toHaveLength(1);
    expect(result.result?.devices[0].bmcMac).toBe(NEW_MAC);
    expect(result.result?.devices[0].commissioningStatus).toBe('Detected');
  });

  it('dedups a device discovered in more than one scanned subnet into a single row', async () => {
    const dev = { '10.0.0.10': { mac: NEW_MAC, ipmi: true, redfish: false } };
    const { service } = makeService({
      scanResults: {},
      plans: [
        {
          status: 'complete',
          result: { scanResults: { results: { '10.0.0.0/24': { errored: false, results: dev } } } },
        },
        {
          status: 'complete',
          result: { scanResults: { results: { '10.0.1.0/24': { errored: false, results: dev } } } },
        },
      ],
    });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result.status).toBe('complete');
    expect(result.result?.devices).toHaveLength(1);
    expect(result.result?.devices[0].bmcIp).toBe('10.0.0.10');
  });

  it('tags an in-progress (role=null) match with its lifecycle-derived commissioning status', async () => {
    const { service } = makeService({
      scanResults: scanResults({ '10.0.0.20': { mac: NEW_MAC, ipmi: true, redfish: false } }),
      interfaces: [{ macAddress: NEW_MAC, device: { role: null, server: { lifecycleStatus: 'PROVISIONING' } } }],
    });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result.result?.devices).toHaveLength(1);
    expect(result.result?.devices[0].commissioningStatus).toBe('InProgress');
  });

  it('enforces the commissioning role before scanning', async () => {
    const { service, contextService } = makeService({ scanResults: scanResults({}) });
    await service.pollScanSession(ZONE_ID, SESSION_ID);
    expect(contextService.requirePermission).toHaveBeenCalled();
  });

  it('excludes MAC-less (L3) IPs already assigned to a live commissioned device', async () => {
    const { service } = makeService({
      scanResults: scanResults({
        '10.0.0.30': { mac: 'N/A', ipmi: true, redfish: false },
        '10.0.0.31': { mac: '', ipmi: true, redfish: false },
      }),
      ipRows: [{ address: '10.0.0.30', deviceRole: 'Server', lifecycleStatus: 'INVENTORY' }],
    });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result.result?.devices).toHaveLength(1);
    expect(result.result?.devices[0].bmcIp).toBe('10.0.0.31');
  });

  it('flags a partial result when some subnets succeed and others fail (not a clean complete)', async () => {
    const { service } = makeService({
      scanResults: {},
      plans: [
        {
          status: 'complete',
          result: { scanResults: scanResults({ '10.0.0.10': { mac: NEW_MAC, ipmi: true, redfish: false } }) },
        },
        { status: 'failed', error: 'subnet 2 unreachable' },
      ],
    });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result.status).toBe('complete');
    expect(result.result?.partial).toBe(true);
    expect(result.result?.subnetsTotal).toBe(2);
    expect(result.result?.subnetsFailed).toBe(1);
    expect(result.result?.failedSubnets).toEqual([{ subnet: '10.0.1.0/24', error: 'subnet 2 unreachable' }]);
  });

  it('reports a non-partial result when every subnet scan succeeds', async () => {
    const { service } = makeService({
      scanResults: scanResults({ '10.0.0.10': { mac: NEW_MAC, ipmi: true, redfish: false } }),
    });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result.result?.partial).toBe(false);
    expect(result.result?.subnetsFailed).toBe(0);
    expect(result.result?.subnetsTotal).toBe(1);
    expect(result.result?.failedSubnets).toEqual([]);
  });

  it('counts a subnet the zone controller marked errored as failed and partial, with a complete status and no devices', async () => {
    const { service } = makeService({
      scanResults: { results: { '10.0.0.0/24': { errored: true, results: {} } } },
    });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result.status).toBe('complete');
    expect(result.result).toEqual({
      devices: [],
      total: 0,
      hostsTotal: 0,
      knownDevices: 0,
      partial: true,
      subnetsTotal: 1,
      subnetsFailed: 1,
      failedSubnets: [{ subnet: '10.0.0.0/24', error: 'scan failed' }],
      subnets: [
        {
          subnet: '10.0.0.0/24',
          status: 'failed',
          startedAtMs: null,
          runningAtMs: null,
          deadlineAtMs: null,
          budgetMs: null,
          completedAtMs: null,
          hostsFound: null,
          knownDevices: null,
          newDevices: null,
          error: { reason: 'unknown', message: 'scan failed' },
        },
      ],
    });
  });

  it('carries the zone-controller reason for an errored subnet when its output names one', async () => {
    const { service } = makeService({
      scanResults: { results: { '10.0.0.0/24': { errored: true, error: 'host discovery timed out', results: {} } } },
    });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result.result?.failedSubnets).toEqual([{ subnet: '10.0.0.0/24', error: 'host discovery timed out' }]);
    expect(result.result?.subnets[0]?.error).toEqual({
      reason: 'discovery_timeout',
      message: 'host discovery timed out',
    });
  });

  it('passes the zone-controller reason code through ahead of the text', async () => {
    const { service } = makeService({
      scanResults: {
        results: {
          '10.0.0.0/24': { errored: true, error: 'nmap scan failed: exit 1', reason: 'nmap_failed', results: {} },
        },
      },
    });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result.result?.subnets[0]?.error).toEqual({ reason: 'nmap_failed', message: 'nmap scan failed: exit 1' });
  });

  it('classifies a plan the consumer failed from its text', async () => {
    const { service } = makeService({
      scanResults: {},
      plans: [
        { status: 'complete', result: { scanResults: scanResults({}) } },
        { status: 'failed', error: SCAN_STEP_FAILED_MESSAGE, startedAtMs: 1_000, completedAtMs: 9_000 },
      ],
    });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result.result?.subnets[1]).toMatchObject({
      subnet: '10.0.1.0/24',
      status: 'failed',
      startedAtMs: 1_000,
      completedAtMs: 9_000,
      error: { reason: 'bridge_failed', message: SCAN_STEP_FAILED_MESSAGE },
    });
  });

  it('reports progress with one timed state per subnet in session order while any plan is unsettled', async () => {
    const { service } = makeService({
      scanResults: {},
      sessionStartedAtMs: 500,
      plans: [
        { status: 'pending', startedAtMs: 1_000 },
        { status: 'pending', startedAtMs: 1_000, runningAtMs: 2_000, deadlineAtMs: 122_000, budgetMs: 120_000 },
        {
          status: 'complete',
          startedAtMs: 1_000,
          runningAtMs: 2_000,
          completedAtMs: 6_000,
          result: {
            scanResults: { results: { '10.0.2.0/24': { errored: false, results: { '10.0.2.10': { mac: NEW_MAC } } } } },
          },
        },
      ],
    });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result).toEqual({
      status: 'pending',
      progress: {
        startedAtMs: 500,
        subnetsTotal: 3,
        subnetsSettled: 1,
        subnets: [
          expect.objectContaining({ subnet: '10.0.0.0/24', status: 'queued', startedAtMs: 1_000, runningAtMs: null }),
          expect.objectContaining({
            subnet: '10.0.1.0/24',
            status: 'discovering',
            runningAtMs: 2_000,
            deadlineAtMs: 122_000,
            budgetMs: 120_000,
          }),
          expect.objectContaining({ subnet: '10.0.2.0/24', status: 'complete', completedAtMs: 6_000, hostsFound: 1 }),
        ],
      },
    });
  });

  it('reports a null session start for a session stored before timing was recorded', async () => {
    const { service } = makeService({ scanResults: {}, plans: [{ status: 'pending' }] });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result.progress?.startedAtMs).toBeNull();
    expect(result.progress?.subnets[0]).toMatchObject({ status: 'queued', startedAtMs: null });
  });

  it('counts the hosts, the known devices and the new devices on completion, per subnet and in total', async () => {
    const { service } = makeService({
      scanResults: scanResults({
        '10.0.0.10': { mac: KNOWN_MAC, ipmi: true, redfish: false },
        '10.0.0.11': { mac: NEW_MAC, ipmi: true, redfish: true },
      }),
      interfaces: [{ macAddress: KNOWN_MAC, device: { role: 'Server', server: { lifecycleStatus: 'INVENTORY' } } }],
    });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result.result).toMatchObject({ total: 1, hostsTotal: 2, knownDevices: 1, partial: false });
    expect(result.result?.subnets).toEqual([
      expect.objectContaining({
        subnet: '10.0.0.0/24',
        status: 'complete',
        hostsFound: 2,
        knownDevices: 1,
        newDevices: 1,
      }),
    ]);
  });

  it('turns an expired plan into a failed subnet with the expired reason and a partial result', async () => {
    const { service } = makeService({
      scanResults: {},
      plans: [
        {
          status: 'complete',
          result: { scanResults: scanResults({ '10.0.0.10': { mac: NEW_MAC, ipmi: true, redfish: false } }) },
        },
        { status: 'expired' },
      ],
    });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result.status).toBe('complete');
    expect(result.result).toMatchObject({ partial: true, subnetsFailed: 1, total: 1 });
    expect(result.result?.subnets[1]).toMatchObject({
      subnet: '10.0.1.0/24',
      status: 'failed',
      error: { reason: 'expired' },
    });
    expect(result.result?.failedSubnets[0]?.subnet).toBe('10.0.1.0/24');
  });

  it('reports a session whose every plan failed as complete and partial, one failed state per subnet', async () => {
    const { service } = makeService({
      scanResults: {},
      plans: [{ status: 'expired' }, { status: 'failed', error: SCAN_STEP_FAILED_MESSAGE }],
    });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result.status).toBe('complete');
    expect(result.result).toMatchObject({
      devices: [],
      total: 0,
      hostsTotal: 0,
      knownDevices: 0,
      partial: true,
      subnetsTotal: 2,
      subnetsFailed: 2,
      failedSubnets: [
        { subnet: '10.0.0.0/24', error: 'Scan result expired before it was read' },
        { subnet: '10.0.1.0/24', error: SCAN_STEP_FAILED_MESSAGE },
      ],
    });
    expect(result.result?.subnets.map(({ subnet, status, error }) => ({ subnet, status, error }))).toEqual([
      {
        subnet: '10.0.0.0/24',
        status: 'failed',
        error: { reason: 'expired', message: 'Scan result expired before it was read' },
      },
      {
        subnet: '10.0.1.0/24',
        status: 'failed',
        error: { reason: 'bridge_failed', message: SCAN_STEP_FAILED_MESSAGE },
      },
    ]);
  });

  it('reports a single subnet whose host discovery timed out as complete and partial with the remedy key', async () => {
    const { service } = makeService({
      scanResults: {
        results: {
          '10.0.0.0/24': { errored: true, error: 'Host discovery timed out for 10.0.0.0/24', results: {} },
        },
      },
    });

    const result = await service.pollScanSession(ZONE_ID, SESSION_ID);

    expect(result.status).toBe('complete');
    expect(result.result).toMatchObject({ total: 0, hostsTotal: 0, partial: true, subnetsTotal: 1, subnetsFailed: 1 });
    expect(result.result?.subnets[0]).toMatchObject({
      status: 'failed',
      error: { reason: 'discovery_timeout', message: 'Host discovery timed out for 10.0.0.0/24' },
    });
  });
});

function makeMutationService(
  overrides: {
    zone?: { id: string; organizationId: string } | null;
    commissioningDevice?: { id: string; zoneId: string | null } | null;
    serverLifecycle?: ServerLifecycleStatus | null;
    serverFound?: boolean;
    claimedCount?: number;
    deviceForRetry?: unknown;
    deviceCreateError?: unknown;
    existingBmcInterface?: { id: string } | null;
    bmcIpHeldBy?: { id: string; interfaceId: string; deviceId: string };
    interfaceRows?: Array<{ id: string }>;
    commissionDevice?: ReturnType<typeof vi.fn>;
    requirePermission?: ReturnType<typeof vi.fn>;
    queueJobs?: Array<Record<string, unknown>>;
    collectionJobs?: Array<Record<string, unknown>>;
    managementSubnets?: string[];
    progressDevices?: unknown[];
    zoneStatuses?: Array<{ isOnline: boolean }>;
    operator?: boolean;
  } = {},
) {
  const tx = {
    $queryRaw: vi.fn(async (query?: { sql?: string }) =>
      query?.sql?.includes('"IpAddress"')
        ? overrides.bmcIpHeldBy
          ? [overrides.bmcIpHeldBy]
          : []
        : [{ '?column?': 1 }],
    ),
    $executeRaw: vi.fn(async (..._args: [readonly string[], { values: unknown[] }]) => 1),
    device: {
      create: vi.fn(async () => {
        if (overrides.deviceCreateError) throw overrides.deviceCreateError;
        return { id: DEVICE_ID };
      }),
      update: vi.fn(async () => ({ id: DEVICE_ID })),
      updateMany: vi.fn(async () => ({ count: overrides.claimedCount ?? 1 })),
    },
    interface: {
      create: vi.fn(async () => ({ id: 'iface-1' })),
      findFirst: vi.fn(async () => overrides.existingBmcInterface ?? null),
      findMany: vi.fn(async () => overrides.interfaceRows ?? [{ id: 'iface-1' }]),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    ipAddress: {
      create: vi.fn(async () => ({ id: 'ip-1' })),
      update: vi.fn(async () => ({ id: 'ip-1' })),
      findMany: vi.fn(async () => [{ id: 'ip-1' }]),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    tag: { upsert: vi.fn(async () => ({ id: TAG_ID })) },
    tagAssignment: { create: vi.fn(async () => ({})) },
    job: { updateMany: vi.fn(async () => ({ count: 1 })) },
    deployment: { updateMany: vi.fn(async () => ({ count: 0 })) },
    server: {
      findUnique: vi.fn(async () =>
        overrides.serverFound === false ? null : { lifecycleStatus: overrides.serverLifecycle ?? null },
      ),
      update: vi.fn(async () => ({ lifecycleStatus: 'INVENTORY' })),
    },
  };

  const commissionDevice = overrides.commissionDevice ?? vi.fn(async () => undefined);

  const prisma = {
    $transaction: vi.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
    $queryRaw: vi.fn(
      async (): Promise<Array<Record<string, string | boolean>>> =>
        (overrides.managementSubnets ?? []).map((prefix) => ({ prefix })),
    ),
    zone: {
      findUnique: vi.fn(async () =>
        overrides.zone === undefined
          ? { id: ZONE_ID, organizationId: ORG_ID, deletedAt: null }
          : overrides.zone
            ? { ...overrides.zone, deletedAt: null }
            : null,
      ),
    },
    device: {
      findUnique: vi.fn(async (args: { where: Record<string, unknown> }) =>
        'role' in args.where
          ? overrides.commissioningDevice === undefined
            ? { id: DEVICE_ID, zoneId: ZONE_ID }
            : overrides.commissioningDevice
          : (overrides.deviceForRetry ?? null),
      ),
      update: vi.fn(async () => ({ id: DEVICE_ID })),
      findMany: vi.fn(async () => overrides.progressDevices ?? []),
    },
    zoneStatus: { findMany: vi.fn(async () => overrides.zoneStatuses ?? [{ isOnline: true }]) },
    job: {
      create: vi.fn(async () => ({ id: DEVICE_ID })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    layer: { findUnique: vi.fn(async () => ({ id: 'layer-light' })) },
    server: {
      update: vi.fn(async () => ({ deviceId: DEVICE_ID, lifecycleStatus: ServerLifecycleStatus.PROVISIONING })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUnique: vi.fn(async () =>
        overrides.serverFound === false ? null : { lifecycleStatus: overrides.serverLifecycle ?? null },
      ),
    },
  };

  const contextService = {
    organizationId: ORG_ID,
    userId: USER_ID,
    requirePermission: overrides.requirePermission ?? vi.fn(),
  };
  const eventEmitter = { emitAsync: vi.fn(async () => []) };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const deviceSecretService = {
    write: vi.fn(async () => undefined),
    invalidateAll: vi.fn(async () => undefined),
    sealEphemeral: vi.fn(async (..._args: unknown[]) => ({ ephPub: 'eph', ciphertext: 'ct', tag: 'tag' })),
  };
  const deviceRecordPublisher = { writeForDevice: vi.fn(async () => true) };
  const dhcpPublisher = { republishForDevice: vi.fn(async () => {}) };
  const zctrlCommissioningService = { commissionDevice };
  const zctrlEnrichmentService = {
    startEnrichment: vi.fn(async (_zoneId: string, _bmcIp: string, seal: (planId: string) => Promise<unknown>) => {
      await seal(ENRICH_JOB_ID);
      return { success: true, planId: ENRICH_JOB_ID };
    }),
  };
  const zctrlPowerControlService = {
    checkPowerStatus: vi.fn(async () => ({ id: 'bull-job-1' })),
    waitForJobCompletion: vi.fn(async () => 'completed' as string),
  };
  const zctrlQueueService = {
    getLifecycleQueue: vi.fn(() => ({ getJobs: vi.fn(async () => overrides.queueJobs ?? []) })),
    getCollectionQueue: vi.fn(() => ({ getJobs: vi.fn(async () => overrides.collectionJobs ?? []) })),
  };
  const redis = {
    scan: vi.fn(async (..._args: unknown[]) => ['0', []] as [string, string[]]),
    get: vi.fn(async (_key: string) => null as string | null),
    set: vi.fn(async (..._args: unknown[]) => 'OK'),
    eval: vi.fn(async (..._args: unknown[]) => 1),
    del: vi.fn(async (..._args: unknown[]) => 1),
    pipeline: vi.fn(() => ({ get: vi.fn(), exec: vi.fn(async () => [] as unknown[]) })),
  };
  const zctrlNetworkScanService = { startScan: vi.fn(async () => ({ planId: 'scan-plan-1' })) };
  const eventBus = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
  const lifecycleInbound = { recordPlanCancelled: vi.fn(async () => true) };

  const Service = overrides.operator ? OperatorCommissioningService : CommissioningService;
  const service = new Service(
    redis as never,
    zctrlNetworkScanService as never,
    zctrlEnrichmentService as never,
    zctrlCommissioningService as never,
    zctrlPowerControlService as never,
    zctrlQueueService as never,
    {
      resolve: vi.fn(async () => ({
        device: { id: DEVICE_ID, ipmiBootDeviceOverride: null },
        zoneId: ZONE_ID,
        bmcIp: '10.0.0.1',
        bmcSecret: { ephPub: 'eph', ciphertext: 'ct', tag: 'tag' },
      })),
    } as never,
    prisma as never,
    contextService as never,
    eventEmitter as never,
    deviceSecretService as never,
    deviceRecordPublisher as never,
    dhcpPublisher as never,
    logger as never,
    new DiscoveryPendingReader(redis as never, logger as never),
    createDeviceTelemetrySyncMock(),
    lifecycleInbound,
    eventBus as never,
  );

  return {
    service,
    eventBus,
    prisma,
    tx,
    contextService,
    eventEmitter,
    deviceSecretService,
    deviceRecordPublisher,
    dhcpPublisher,
    zctrlCommissioningService,
    zctrlEnrichmentService,
    zctrlPowerControlService,
    zctrlNetworkScanService,
    zctrlQueueService,
    commissionDevice,
    lifecycleInbound,
    logger,
    redis,
  };
}

describe('OperatorCommissioningService zone scope', () => {
  beforeEach(() => vi.clearAllMocks());
  const OTHER_ORG_ID = 'org-supplier-other';

  it('cancels in a zone the caller org does not own, as the zone org', async () => {
    const { service, prisma, contextService } = makeMutationService({
      operator: true,
      zone: { id: ZONE_ID, organizationId: OTHER_ORG_ID },
      serverLifecycle: ServerLifecycleStatus.FAILED,
    });
    await service.cancelCommissioning(ZONE_ID, DEVICE_ID);
    expect(contextService.requirePermission).not.toHaveBeenCalled();
    expect(prisma.device.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ supplierId: OTHER_ORG_ID, zoneId: ZONE_ID }) }),
    );
  });

  it('commissions into a zone the caller org does not own, with the zone org as supplier', async () => {
    const { service, tx, contextService } = makeMutationService({
      operator: true,
      zone: { id: ZONE_ID, organizationId: OTHER_ORG_ID },
    });
    await service.commissionDevices(ZONE_ID, [
      { bmcMac: 'AA:BB:CC:DD:EE:01', bmcUsername: 'admin', bmcPassword: 'secret' } as never,
    ]);
    expect(contextService.requirePermission).not.toHaveBeenCalled();
    expect(tx.device.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ supplierId: OTHER_ORG_ID, zoneId: ZONE_ID }) }),
    );
  });

  it('refuses the same zone on the tenant path', async () => {
    const { service } = makeMutationService({ zone: { id: ZONE_ID, organizationId: OTHER_ORG_ID } });
    await expect(service.cancelCommissioning(ZONE_ID, DEVICE_ID)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('throws NotFoundException for a missing zone', async () => {
    const { service } = makeMutationService({ operator: true, zone: null });
    await expect(service.getCommissioningProgress(ZONE_ID)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('CommissioningService authorization & tenant scoping', () => {
  beforeEach(() => vi.clearAllMocks());

  it('requires the device:create permission before commissioning', async () => {
    const { service, contextService } = makeMutationService();
    await service.getCommissioningProgress(ZONE_ID).catch(() => undefined);
    expect(contextService.requirePermission).toHaveBeenCalledWith('device', 'create');
  });

  it('propagates the error when requirePermission throws (caller is not authorized)', async () => {
    const denied = new Error('forbidden');
    const requirePermission = vi.fn(() => {
      throw denied;
    });
    const { service, prisma } = makeMutationService({ requirePermission });
    await expect(service.acknowledgeCommissioning(ZONE_ID, DEVICE_ID)).rejects.toBe(denied);
    expect(prisma.zone.findUnique).not.toHaveBeenCalled();
    expect(prisma.device.findUnique).not.toHaveBeenCalled();
  });

  it('throws NotFoundException when the zone is not in the caller org (requireZone)', async () => {
    const { service } = makeMutationService({ zone: null });
    await expect(service.commissionDevices(ZONE_ID, [{ bmcMac: 'AA:BB:CC:DD:EE:01' } as never])).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('throws NotFoundException when the commissioning device is missing (requireCommissioningDevice)', async () => {
    const { service, prisma } = makeMutationService({ commissioningDevice: null });
    await expect(service.acknowledgeCommissioning(ZONE_ID, DEVICE_ID)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('CommissioningService commissionDevices (mutation/saga/secret)', () => {
  beforeEach(() => vi.clearAllMocks());

  const deviceInput = { bmcMac: 'AA:BB:CC:DD:EE:01', bmcUsername: 'admin', bmcPassword: 'secret' };

  it('creates device + seals creds in one transaction, then enqueues the commission saga post-commit', async () => {
    const { service, prisma, tx, deviceSecretService, deviceRecordPublisher, commissionDevice } = makeMutationService();

    const result = await service.commissionDevices(ZONE_ID, [deviceInput as never]);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.device.create).toHaveBeenCalledTimes(1);
    expect(tx.interface.create).toHaveBeenCalledTimes(1);
    expect(deviceSecretService.write).toHaveBeenCalledTimes(1);
    expect(deviceSecretService.write).toHaveBeenCalledWith(
      DEVICE_ID,
      expect.anything(),
      expect.anything(),
      { user: 'admin', pass: 'secret' },
      USER_ID,
      expect.objectContaining({ skipIfLivePresent: true, tx }),
    );
    expect(prisma.job.create).toHaveBeenCalledTimes(1);
    expect(prisma.job.create).toHaveBeenCalledWith({
      data: {
        id: DEVICE_ID,
        jobType: JobType.Commission,
        status: JobStatus.Pending,
        device: { connect: { id: DEVICE_ID } },
        job: {
          zoneId: ZONE_ID,
          bmcMacAddress: 'AA:BB:CC:DD:EE:01',
          bmcIp: null,
          liveLayerId: null,
          ipxeBuildTarget: null,
          purgeTtys: null,
        },
      },
    });
    expect(commissionDevice).toHaveBeenCalledTimes(1);
    expect(commissionDevice).toHaveBeenCalledWith(DEVICE_ID, DEVICE_ID, {}, ZONE_ID, undefined);
    expect(prisma.job.create.mock.invocationCallOrder[0]).toBeLessThan(commissionDevice.mock.invocationCallOrder[0]);
    expect(prisma.job.create.mock.invocationCallOrder[0]).toBeLessThan(
      deviceRecordPublisher.writeForDevice.mock.invocationCallOrder[0],
    );

    expect(result.success).toBe(true);
    expect(result.createdCount).toBe(1);
    expect(result.deviceIds).toEqual([DEVICE_ID]);
    expect(result.failedDevices).toBeUndefined();
  });

  it('names the device inside the onboarding transaction when a prefix is chosen', async () => {
    const { service, tx, deviceSecretService } = makeMutationService();

    await service.commissionDevices(ZONE_ID, [{ ...deviceInput, internalNamePrefix: 'gpu' } as never]);

    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const [sql] = tx.$executeRaw.mock.calls[0] as unknown as [{ sql: string; values: unknown[] }];
    expect(sql.sql).toContain('next_device_internal_name');
    expect(sql.values).toEqual(['gpu', DEVICE_ID]);
    expect(tx.device.create.mock.invocationCallOrder[0]).toBeLessThan(tx.$executeRaw.mock.invocationCallOrder[0]);
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      deviceSecretService.write.mock.invocationCallOrder[0],
    );
  });

  it('leaves the device unnamed when no prefix is chosen', async () => {
    const { service, tx } = makeMutationService();

    await service.commissionDevices(ZONE_ID, [deviceInput as never]);

    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('publishes the device_record superseding placeholders before the saga reboots the box', async () => {
    const { service, deviceRecordPublisher, commissionDevice } = makeMutationService();

    await service.commissionDevices(ZONE_ID, [deviceInput as never]);

    expect(deviceRecordPublisher.writeForDevice).toHaveBeenCalledWith(DEVICE_ID, { supersedePlaceholders: true });
    expect(deviceRecordPublisher.writeForDevice.mock.invocationCallOrder[0]).toBeLessThan(
      commissionDevice.mock.invocationCallOrder[0],
    );
  });

  const enrichedInput: CommissioningDeviceInput = {
    bmcMac: 'AA:BB:CC:DD:EE:01',
    bmcIp: '',
    bmcUsername: 'admin',
    bmcPassword: 'secret',
    nicMac: 'aa-bb-cc-dd-ee-01',
  };

  it('stores the chosen live OS in the commission job payload', async () => {
    const { service, prisma } = makeMutationService();

    await service.commissionDevices(ZONE_ID, [{ ...enrichedInput, liveOs: 'brokkr-live-light' }]);

    expect(prisma.layer.findUnique).toHaveBeenCalledWith({
      where: { slug: 'brokkr-live-light' },
      select: { id: true },
    });
    expect(prisma.job.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ job: expect.objectContaining({ liveLayerId: 'layer-light' }) }),
      }),
    );
  });

  it('stores the boot options in the commission job and republishes DHCP once the job carries the target', async () => {
    const { service, prisma, dhcpPublisher } = makeMutationService();

    await service.commissionDevices(ZONE_ID, [{ ...enrichedInput, ipxeBuildTarget: 'SNP', purgeTtys: true }]);

    expect(prisma.job.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ job: expect.objectContaining({ ipxeBuildTarget: 'SNP', purgeTtys: true }) }),
      }),
    );
    expect(dhcpPublisher.republishForDevice).toHaveBeenCalledWith(DEVICE_ID);
    expect(prisma.job.create.mock.invocationCallOrder[0]).toBeLessThan(
      dhcpPublisher.republishForDevice.mock.invocationCallOrder[0],
    );
  });

  it.each([
    ['cdrom', 'cdrom'],
    ['pxe', null],
    [undefined, null],
  ] as const)(
    'creates the device with boot override %s -> %s so the commission saga boots the chosen media',
    async (bootDevice, expected) => {
      const { service, tx } = makeMutationService();

      await service.commissionDevices(ZONE_ID, [{ ...enrichedInput, bootDevice }]);

      expect(tx.device.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ ipmiBootDeviceOverride: expected }),
      });
    },
  );

  it('leaves DHCP to its usual triggers when the device inherits the prefix target', async () => {
    const { service, dhcpPublisher } = makeMutationService();

    await service.commissionDevices(ZONE_ID, [{ ...enrichedInput, purgeTtys: true }]);

    expect(dhcpPublisher.republishForDevice).not.toHaveBeenCalled();
  });

  it('reports a live OS missing from the catalog as a failed device and creates nothing', async () => {
    const { service, prisma, tx, commissionDevice } = makeMutationService();
    prisma.layer.findUnique.mockResolvedValueOnce(null);

    const result = await service.commissionDevices(ZONE_ID, [{ ...enrichedInput, liveOs: 'brokkr-live-light' }]);

    expect(result.success).toBe(false);
    expect(result.failedDevices).toEqual([
      { bmcMac: enrichedInput.bmcMac, error: expect.stringContaining('brokkr-live-light is not in the layer catalog') },
    ]);
    expect(tx.device.create).not.toHaveBeenCalled();
    expect(commissionDevice).not.toHaveBeenCalled();
  });

  it('creates the eth0 row without a MAC when the BMC reports the NIC MAC', async () => {
    const { service, tx, logger } = makeMutationService();

    await service.commissionDevices(ZONE_ID, [enrichedInput]);

    expect(tx.interface.create).toHaveBeenCalledTimes(2);
    expect(tx.interface.create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ data: expect.objectContaining({ name: 'IPMI', macAddress: 'AA:BB:CC:DD:EE:01' }) }),
    );
    expect(tx.interface.create).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ data: expect.objectContaining({ name: 'eth0', macAddress: null }) }),
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('shares the NIC MAC'));
  });

  it('keeps the NIC MAC on eth0 when it differs from the BMC MAC', async () => {
    const { service, tx, logger } = makeMutationService();

    await service.commissionDevices(ZONE_ID, [{ ...enrichedInput, nicMac: 'aa:bb:cc:dd:ee:02' }]);

    expect(tx.interface.create).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ data: expect.objectContaining({ name: 'eth0', macAddress: 'aa:bb:cc:dd:ee:02' }) }),
    );
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('shares the NIC MAC'));
  });

  it('names the device from its BMC MAC digits and keeps the MAC on the IPMI row', async () => {
    const { service, tx } = makeMutationService();

    await service.commissionDevices(ZONE_ID, [deviceInput as never]);

    expect(tx.device.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ name: 'aabbccddee01' }) }),
    );
    expect(tx.interface.create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ data: expect.objectContaining({ name: 'IPMI', macAddress: 'AA:BB:CC:DD:EE:01' }) }),
    );
  });

  const macLessInput: CommissioningDeviceInput = {
    bmcMac: '',
    bmcIp: '192.168.105.14',
    bmcUsername: 'admin',
    bmcPassword: 'secret',
  };

  it('names a commission with no BMC MAC from its BMC address and stores a null IPMI MAC', async () => {
    const { service, tx } = makeMutationService();

    const result = await service.commissionDevices(ZONE_ID, [macLessInput]);

    expect(result.failedDevices).toBeUndefined();
    expect(tx.device.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ name: 'bmc-192-168-105-14' }) }),
    );
    expect(tx.interface.create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ data: expect.objectContaining({ name: 'IPMI', macAddress: null }) }),
    );
    expect(tx.ipAddress.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ address: '192.168.105.14', interfaceId: 'iface-1' }) }),
    );
  });

  it('scopes the BMC address lookup to the commissioning zone', async () => {
    const { service, tx } = makeMutationService();

    await service.commissionDevices(ZONE_ID, [macLessInput]);

    const ipLookups = tx.$queryRaw.mock.calls
      .map(([query]) => query)
      .filter((query) => query?.sql?.includes('"IpAddress"'));
    expect(ipLookups).toHaveLength(1);
    expect(ipLookups[0]).toEqual(expect.objectContaining({ values: expect.arrayContaining([ZONE_ID]) }));
  });

  it('fails the row, not the request, when neither a BMC MAC nor a BMC address is given', async () => {
    const { service, tx } = makeMutationService();

    const result = await service.commissionDevices(ZONE_ID, [{ ...macLessInput, bmcIp: '' }]);

    expect(tx.device.create).not.toHaveBeenCalled();
    expect(result.failedDevices).toEqual([{ bmcMac: '', error: expect.stringContaining('BMC MAC or a BMC address') }]);
  });

  it('writes no tag, and creates the commission job before the first record publish', async () => {
    const { service, prisma, tx, deviceRecordPublisher } = makeMutationService();

    await service.commissionDevices(ZONE_ID, [{ ...enrichedInput, liveOs: 'brokkr-live' }]);

    expect(tx.tag.upsert).not.toHaveBeenCalled();
    expect(tx.tagAssignment.create).not.toHaveBeenCalled();
    expect(prisma.job.create.mock.invocationCallOrder[0]).toBeLessThan(
      deviceRecordPublisher.writeForDevice.mock.invocationCallOrder[0],
    );
  });

  it('translates the duplicate-name unique violation (P2002) into a generic duplication failure', async () => {
    const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
      meta: { target: 'Device_active_onboarding_name_unique' },
    });
    const { service, commissionDevice } = makeMutationService({ deviceCreateError: p2002 });

    const result = await service.commissionDevices(ZONE_ID, [deviceInput as never]);

    expect(commissionDevice).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.createdCount).toBe(0);
    expect(result.failedDevices?.[0].bmcMac).toBe('AA:BB:CC:DD:EE:01');
    expect(result.failedDevices?.[0].error).toContain('already exists');
  });

  it('refuses a BMC MAC already on a device in the zone before assigning its BMC IP', async () => {
    const { service, tx, commissionDevice } = makeMutationService({
      existingBmcInterface: { id: 'iface-existing' },
      bmcIpHeldBy: { id: 'ip-existing', interfaceId: 'iface-existing', deviceId: 'device-existing' },
    });

    const result = await service.commissionDevices(ZONE_ID, [{ ...deviceInput, bmcIp: '192.168.105.21' } as never]);

    expect(result.failedDevices).toEqual([
      { bmcMac: 'AA:BB:CC:DD:EE:01', error: 'BMC AA:BB:CC:DD:EE:01 already exists in this data center' },
    ]);
    expect(tx.interface.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          type: InterfaceType.IPMI_BMC,
          deletedAt: null,
          macAddress: { equals: 'aa:bb:cc:dd:ee:01', mode: 'insensitive' },
          device: { zoneId: ZONE_ID, deletedAt: null },
        }),
      }),
    );
    expect(tx.device.create).not.toHaveBeenCalled();
    expect(commissionDevice).not.toHaveBeenCalled();
  });

  it.each(['AA-BB-CC-DD-EE-01', 'aabbccddee01', 'aabb.ccdd.ee01', ' AA:BB:CC:DD:EE:01 '])(
    'probes the stored canonical form for the separator variant %j of a BMC MAC',
    async (bmcMac) => {
      const { service, tx } = makeMutationService({ existingBmcInterface: { id: 'iface-existing' } });

      const result = await service.commissionDevices(ZONE_ID, [{ ...deviceInput, bmcMac } as never]);

      expect(result.success).toBe(false);
      expect(result.failedDevices?.[0].error).toContain('already exists');
      expect(tx.interface.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ macAddress: { equals: 'aa:bb:cc:dd:ee:01', mode: 'insensitive' } }),
        }),
      );
    },
  );

  it('recognizes the duplicate when P2002 reports meta.target as a column array', async () => {
    const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
      meta: { target: ['supplierId', 'zoneId', 'name'] },
    });
    const { service } = makeMutationService({ deviceCreateError: p2002 });

    const result = await service.commissionDevices(ZONE_ID, [deviceInput as never]);
    expect(result.failedDevices?.[0].error).toContain('already exists');
  });

  it('recognizes the duplicate when the raw partial index surfaces as a driver 23505 error', async () => {
    const driverErr = Object.assign(new Error('insert failed'), {
      cause: {
        code: '23505',
        message: 'duplicate key value violates unique constraint "Device_active_onboarding_name_unique"',
      },
    });
    const { service } = makeMutationService({ deviceCreateError: driverErr });

    const result = await service.commissionDevices(ZONE_ID, [deviceInput as never]);
    expect(result.failedDevices?.[0].error).toContain('already exists');
  });

  const adapterP2002 = (index: string) =>
    new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`supplierId`,`zoneId`,`name`)', {
      code: 'P2002',
      clientVersion: 'test',
      meta: {
        modelName: 'Device',
        driverAdapterError: {
          name: 'DriverAdapterError',
          cause: {
            originalCode: '23505',
            originalMessage: `duplicate key value violates unique constraint "${index}"`,
            kind: 'UniqueConstraintViolation',
          },
        },
      },
    });

  it('recognizes the duplicate when adapter-pg reports the index only under meta.driverAdapterError', async () => {
    const { service } = makeMutationService({
      deviceCreateError: adapterP2002('Device_active_onboarding_name_unique'),
    });

    const result = await service.commissionDevices(ZONE_ID, [deviceInput as never]);
    expect(result.failedDevices?.[0].error).toContain('already exists');
  });

  it('does NOT mislabel an adapter-pg P2002 from the internalName index as a duplicate BMC', async () => {
    const { service } = makeMutationService({
      deviceCreateError: adapterP2002('Device_active_internalName_ci_unique'),
    });

    const result = await service.commissionDevices(ZONE_ID, [deviceInput as never]);
    expect(result.failedDevices?.[0].error).not.toContain('already exists');
  });

  it('does NOT mislabel a unique violation from another index (IP race) as a duplicate BMC', async () => {
    const ipP2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
      meta: { target: ['address'] },
    });
    const { service } = makeMutationService({ deviceCreateError: ipP2002 });

    const result = await service.commissionDevices(ZONE_ID, [deviceInput as never]);
    expect(result.createdCount).toBe(0);
    expect(result.failedDevices?.[0].error).not.toContain('already exists');
  });

  it('soft-deletes the committed device and records a failure when the post-commit enqueue rejects', async () => {
    const enqueueErr = new Error('queue down');
    const commissionDevice = vi.fn(async () => {
      throw enqueueErr;
    });
    const { service, deviceSecretService, tx, eventBus } = makeMutationService({ commissionDevice });

    const result = await service.commissionDevices(ZONE_ID, [deviceInput as never]);

    expect(deviceSecretService.invalidateAll).toHaveBeenCalledTimes(1);
    expect(deviceSecretService.invalidateAll).toHaveBeenCalledWith(
      DEVICE_ID,
      expect.objectContaining({ id: USER_ID }),
      'DEVICE_SOFT_DELETED',
      expect.anything(),
    );
    expect(tx.job.updateMany).toHaveBeenCalledWith({
      where: {
        id: DEVICE_ID,
        jobType: JobType.Commission,
        status: { in: [JobStatus.Pending, JobStatus.InProgress] },
      },
      data: { status: JobStatus.Failed, error: 'queue down' },
    });
    expect(eventBus.emit.mock.calls).toEqual([
      [
        'lifecycle.failed',
        {
          jobId: DEVICE_ID,
          jobType: JobType.Commission,
          deviceId: DEVICE_ID,
          deploymentId: null,
          organizationId: null,
          durationMs: null,
          aborted: false,
          reason: 'dispatch_failed',
          error: 'queue down',
        },
      ],
    ]);
    expect(result.success).toBe(false);
    expect(result.createdCount).toBe(0);
    expect(result.failedDevices).toEqual([{ bmcMac: 'AA:BB:CC:DD:EE:01', error: 'queue down' }]);
  });

  it('logs loudly (does not swallow) when the post-enqueue-failure teardown also fails', async () => {
    const commissionDevice = vi.fn(async () => {
      throw new Error('queue down');
    });
    const { service, deviceSecretService, logger } = makeMutationService({ commissionDevice });
    deviceSecretService.invalidateAll.mockRejectedValueOnce(new Error('cleanup boom'));

    const result = await service.commissionDevices(ZONE_ID, [deviceInput as never]);

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('needs manual cleanup'));
    expect(result.failedDevices).toEqual([{ bmcMac: 'AA:BB:CC:DD:EE:01', error: 'queue down' }]);
    expect(result.createdCount).toBe(0);
  });

  it('does not enqueue the saga when Job create fails', async () => {
    const { service, prisma, tx, commissionDevice, deviceSecretService } = makeMutationService();
    prisma.job.create.mockRejectedValueOnce(new Error('job write failed'));

    const result = await service.commissionDevices(ZONE_ID, [deviceInput as never]);

    expect(commissionDevice).not.toHaveBeenCalled();
    expect(tx.job.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.job.updateMany).toHaveBeenCalledWith({
      where: {
        id: DEVICE_ID,
        jobType: JobType.Commission,
        status: { in: [JobStatus.Pending, JobStatus.InProgress] },
      },
      data: { status: JobStatus.Failed, error: 'job write failed' },
    });
    expect(deviceSecretService.invalidateAll).toHaveBeenCalledTimes(1);
    expect(result.createdCount).toBe(0);
    expect(result.failedDevices?.[0].error).toMatch(/job write failed/);
  });
});

describe('CommissioningService acknowledgeCommissioning', () => {
  beforeEach(() => vi.clearAllMocks());

  it('rejects a non-INVENTORY lifecycle with ConflictException', async () => {
    const { service, tx } = makeMutationService({ serverLifecycle: ServerLifecycleStatus.FAILED });
    await expect(service.acknowledgeCommissioning(ZONE_ID, DEVICE_ID)).rejects.toBeInstanceOf(ConflictException);
    expect(tx.device.updateMany).not.toHaveBeenCalled();
  });

  it('promotes an INVENTORY device to role=Server', async () => {
    const { service, tx } = makeMutationService({ serverLifecycle: ServerLifecycleStatus.INVENTORY });
    const result = await service.acknowledgeCommissioning(ZONE_ID, DEVICE_ID);
    expect(tx.device.updateMany).toHaveBeenCalledWith({
      where: { id: DEVICE_ID, role: null, deletedAt: null },
      data: { role: DeviceRole.Server, status: DeviceStatus.ACTIVE },
    });
    expect(result.success).toBe(true);
  });

  it('names a device commissioned without a prefix as gpu once it is promoted', async () => {
    const { service, tx } = makeMutationService({ serverLifecycle: ServerLifecycleStatus.INVENTORY });
    await service.acknowledgeCommissioning(ZONE_ID, DEVICE_ID);
    const [sql] = tx.$executeRaw.mock.calls[0] as unknown as [{ values: unknown[] }];
    expect(sql.values).toEqual(['gpu', DEVICE_ID]);
    expect(tx.device.updateMany.mock.invocationCallOrder[0]).toBeLessThan(tx.$executeRaw.mock.invocationCallOrder[0]);
  });

  it('treats a zero claimed count as a concurrent-assignment ConflictException', async () => {
    const { service } = makeMutationService({
      serverLifecycle: ServerLifecycleStatus.INVENTORY,
      claimedCount: 0,
    });
    await expect(service.acknowledgeCommissioning(ZONE_ID, DEVICE_ID)).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('CommissioningService retryCommissioning (reuse the row in place)', () => {
  beforeEach(() => vi.clearAllMocks());

  const retryInput = { bmcMac: 'AA:BB:CC:DD:EE:01', bmcUsername: 'admin', bmcPassword: 'secret' };

  it('reuses the failed device row in place (no soft-delete/recreate) and re-enqueues the commission saga', async () => {
    const { service, tx, deviceSecretService, commissionDevice } = makeMutationService({
      serverLifecycle: ServerLifecycleStatus.FAILED,
    });

    const result = await service.retryCommissioning(ZONE_ID, DEVICE_ID, retryInput as never);

    expect(deviceSecretService.invalidateAll).not.toHaveBeenCalled();
    expect(tx.device.create).not.toHaveBeenCalled();

    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(tx.deployment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { server: { deviceId: DEVICE_ID }, endDate: null } }),
    );
    expect(tx.device.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: DEVICE_ID }, data: { status: DeviceStatus.PLANNED } }),
    );
    expect(tx.server.update).not.toHaveBeenCalled();
    expect(tx.job.updateMany).toHaveBeenCalledWith({
      where: { id: DEVICE_ID, jobType: JobType.Commission },
      data: { status: JobStatus.Pending, error: null, lastCompletedStep: null },
    });

    expect(commissionDevice).toHaveBeenCalledTimes(1);
    expect(commissionDevice).toHaveBeenCalledWith(DEVICE_ID, DEVICE_ID, {}, ZONE_ID, undefined);
    expect(result.success).toBe(true);
  });

  it('writes the chosen live OS in the lifecycle reset before republishing the record', async () => {
    const { service, tx, deviceRecordPublisher } = makeMutationService({
      serverLifecycle: ServerLifecycleStatus.FAILED,
    });

    await service.retryCommissioning(ZONE_ID, DEVICE_ID, { ...retryInput, liveOs: 'brokkr-live-light' } as never);

    expect(tx.server.update).toHaveBeenCalledWith({
      where: { deviceId: DEVICE_ID },
      data: { liveLayerId: 'layer-light' },
    });
    expect(tx.server.update.mock.invocationCallOrder[0]).toBeLessThan(
      deviceRecordPublisher.writeForDevice.mock.invocationCallOrder[0],
    );
  });

  it('writes the retried boot options onto the claimed server and republishes DHCP for the new target', async () => {
    const { service, tx, dhcpPublisher } = makeMutationService({
      serverLifecycle: ServerLifecycleStatus.FAILED,
    });

    await service.retryCommissioning(ZONE_ID, DEVICE_ID, {
      ...retryInput,
      ipxeBuildTarget: 'SNPONLY',
      purgeTtys: true,
    } as never);

    expect(tx.server.update).toHaveBeenCalledWith({
      where: { deviceId: DEVICE_ID },
      data: { ipxeBuildTarget: 'SNPONLY', purgeTtys: true },
    });
    expect(dhcpPublisher.republishForDevice).toHaveBeenCalledWith(DEVICE_ID);
  });

  it('retry with purgeTtys false writes false onto the claimed server so the serial console comes back', async () => {
    const { service, tx } = makeMutationService({
      serverLifecycle: ServerLifecycleStatus.FAILED,
    });

    await service.retryCommissioning(ZONE_ID, DEVICE_ID, { ...retryInput, purgeTtys: false } as never);

    expect(tx.server.update).toHaveBeenCalledWith({
      where: { deviceId: DEVICE_ID },
      data: { purgeTtys: false },
    });
  });

  it.each([
    ['cdrom', { ipmiBootDeviceOverride: 'cdrom' }],
    ['pxe', { ipmiBootDeviceOverride: null }],
    [undefined, {}],
  ] as const)('retry with boot device %s writes %j onto the device', async (bootDevice, override) => {
    const { service, tx } = makeMutationService({
      serverLifecycle: ServerLifecycleStatus.FAILED,
    });

    await service.retryCommissioning(ZONE_ID, DEVICE_ID, { ...retryInput, bootDevice } as never);

    expect(tx.device.update).toHaveBeenCalledWith({
      where: { id: DEVICE_ID },
      data: { status: DeviceStatus.PLANNED, ...override },
    });
  });

  it('refuses a live OS missing from the catalog before resetting the failed device', async () => {
    const { service, prisma, tx, commissionDevice } = makeMutationService({
      serverLifecycle: ServerLifecycleStatus.FAILED,
    });
    prisma.layer.findUnique.mockResolvedValueOnce(null);

    await expect(
      service.retryCommissioning(ZONE_ID, DEVICE_ID, { ...retryInput, liveOs: 'brokkr-live-light' } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.server.update).not.toHaveBeenCalled();
    expect(commissionDevice).not.toHaveBeenCalled();
  });

  it('records a cancelled attempt on the abandoned plan, keeping its ttl and its other steps, before re-enqueueing', async () => {
    const { service, redis, commissionDevice } = makeMutationService({
      serverLifecycle: ServerLifecycleStatus.FAILED,
    });
    const key = `${ZONE_ID}:bridge:jobs:plan:${DEVICE_ID}`;
    const plan = {
      plan_id: DEVICE_ID,
      status: 'failed',
      steps: [
        { step_name: 'verify_power_on', status: 'failed', error: 'BMC did not answer', attempt: 2, result: { x: 1 } },
      ],
    };
    redis.scan.mockResolvedValue(['0', [key]]);
    redis.get.mockImplementation(async (k: string) => (k === key ? JSON.stringify(plan) : null));
    const order: string[] = [];
    redis.eval.mockImplementation(async () => {
      order.push('set');
      return 1;
    });
    commissionDevice.mockImplementation(async () => {
      order.push('enqueue');
    });

    await service.retryCommissioning(ZONE_ID, DEVICE_ID, retryInput as never);

    const written = redis.eval.mock.calls.map((call) => ({
      script: String(call[0]),
      numkeys: call[1],
      key: call[2],
      expected: call[3],
      value: JSON.parse(String(call[4])),
    }));
    const recorded = written.find(({ value }) =>
      value.steps.some((step: { step_name: string }) => step.step_name === 'cancelled_attempt'),
    );
    expect(recorded?.numkeys).toBe(1);
    expect(recorded?.key).toBe(key);
    expect(recorded?.script).toContain('KEEPTTL');
    expect(recorded?.expected).toBe(JSON.stringify(plan));
    expect(recorded?.value.steps).toEqual([
      {
        step_name: 'verify_power_on',
        status: 'failed',
        error: 'BMC did not answer',
        attempt: 2,
        result: { x: 1 },
        operation: '',
      },
      expect.objectContaining({ step_name: 'cancelled_attempt', operation: 'Cancelled attempt', status: 'cancelled' }),
    ]);
    expect(order.indexOf('set')).toBeLessThan(order.indexOf('enqueue'));
  });

  it('rejects when the target device is not a live commissioning device (requireCommissioningDevice)', async () => {
    const { service } = makeMutationService({ commissioningDevice: null });
    await expect(service.retryCommissioning(ZONE_ID, DEVICE_ID, retryInput as never)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('rejects a non-FAILED device (the gate stops retry wiping qualified/in-flight work)', async () => {
    const { service, deviceSecretService, commissionDevice } = makeMutationService({
      serverLifecycle: ServerLifecycleStatus.INVENTORY,
    });
    await expect(service.retryCommissioning(ZONE_ID, DEVICE_ID, retryInput as never)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(deviceSecretService.invalidateAll).not.toHaveBeenCalled();
    expect(commissionDevice).not.toHaveBeenCalled();
  });
});

describe('CommissioningService retryCommissioningStep (in-place step retry)', () => {
  beforeEach(() => vi.clearAllMocks());

  const PLAN_ID = DEVICE_ID;

  function makePlanJson(overrides?: { stepStatus?: string; sagaName?: string }) {
    return JSON.stringify({
      plan_id: PLAN_ID,
      device_id: DEVICE_ID,
      job_class: overrides?.sagaName ?? 'commission',
      status: 'failed',
      created_at: Date.now() / 1000,
      steps: [
        { step_name: 'reboot_to_live', operation: 'Reboot to live', status: 'complete' },
        {
          step_name: 'deploy_os',
          operation: 'Deploy OS',
          status: overrides?.stepStatus ?? 'failed',
          error: 'disk not found',
        },
        { step_name: 'phone_home', operation: 'Wait for phone home', status: 'pending' },
      ],
    });
  }

  it('resets the failed step to pending, clears FAILED lifecycle, and re-enqueues the saga', async () => {
    const planKey = `${ZONE_ID}:bridge:jobs:plan:${PLAN_ID}`;
    const { service, redis, prisma, zctrlQueueService } = makeMutationService({
      serverLifecycle: ServerLifecycleStatus.FAILED,
    });
    redis.scan.mockResolvedValueOnce(['0', [planKey]]);
    redis.get.mockResolvedValueOnce(makePlanJson());
    (redis as Record<string, unknown>).eval = vi.fn(async () => 1);
    const mockJob = { data: { payload: { device_id: DEVICE_ID, bmc_ip: '10.0.0.1' } } };
    const mockQueue = { getJob: vi.fn(async () => mockJob), getJobs: vi.fn(async () => []) };
    zctrlQueueService.getLifecycleQueue.mockReturnValue(mockQueue);
    (zctrlQueueService as Record<string, unknown>).enqueueSagaJob = vi.fn(async () => ({ id: 'bull-1' }));

    const result = await service.retryCommissioningStep(ZONE_ID, DEVICE_ID);

    expect(result.success).toBe(true);
    expect((redis as Record<string, ReturnType<typeof vi.fn>>).eval).toHaveBeenCalledWith(
      expect.stringContaining('failed'),
      1,
      planKey,
    );
    expect(prisma.server.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { deviceId: DEVICE_ID } }));
    expect((zctrlQueueService as Record<string, ReturnType<typeof vi.fn>>).enqueueSagaJob).toHaveBeenCalledWith(
      ZONE_ID,
      'commission',
      PLAN_ID,
      expect.objectContaining({ device_id: DEVICE_ID }),
      DEVICE_ID,
    );
    expect(prisma.job.updateMany).toHaveBeenCalledWith({
      where: { id: PLAN_ID, jobType: JobType.Commission },
      data: { status: JobStatus.Pending, error: null, lastCompletedStep: null },
    });
  });

  function makeFailedPlanJson(planId: string, sagaName: string, createdAt: number) {
    return JSON.stringify({
      plan_id: planId,
      device_id: DEVICE_ID,
      job_class: sagaName,
      status: 'failed',
      created_at: createdAt,
      steps: [{ step_name: 'wait_for_brokkr_live', operation: 'Wait for Hydra OS Live', status: 'failed' }],
    });
  }

  function retryStepServiceWithPlans(plans: Record<string, string>) {
    const mutation = makeMutationService({ serverLifecycle: ServerLifecycleStatus.FAILED });
    mutation.redis.scan.mockResolvedValueOnce(['0', Object.keys(plans)]);
    mutation.redis.get.mockImplementation(async (key: string) => plans[key] ?? null);
    const evalCmd = vi.fn(async (..._args: unknown[]) => 1);
    const enqueueSagaJob = vi.fn(async (..._args: unknown[]) => ({ id: 'bull-1' }));
    Object.assign(mutation.redis, { eval: evalCmd });
    Object.assign(mutation.zctrlQueueService, { enqueueSagaJob });
    return { ...mutation, evalCmd, enqueueSagaJob };
  }

  it('resumes the failed commission plan, not a later failed inventory_collection plan', async () => {
    const inventoryPlanId = 'inventory-plan-1';
    const commissionKey = `${ZONE_ID}:bridge:jobs:plan:${PLAN_ID}`;
    const { service, evalCmd, enqueueSagaJob } = retryStepServiceWithPlans({
      [commissionKey]: makeFailedPlanJson(PLAN_ID, 'commission', 1_000),
      [`${ZONE_ID}:bridge:jobs:plan:${inventoryPlanId}`]: makeFailedPlanJson(
        inventoryPlanId,
        'inventory_collection',
        2_000,
      ),
    });

    await service.retryCommissioningStep(ZONE_ID, DEVICE_ID);

    expect(evalCmd).toHaveBeenCalledWith(expect.any(String), 1, commissionKey);
    expect(enqueueSagaJob).toHaveBeenCalledWith(
      ZONE_ID,
      'commission',
      PLAN_ID,
      expect.objectContaining({ device_id: DEVICE_ID, storage_layouts: {} }),
      DEVICE_ID,
    );
  });

  it('answers 404 and enqueues nothing when only a system saga plan has a failed step', async () => {
    const inventoryPlanId = 'inventory-plan-1';
    const { service, prisma, evalCmd, enqueueSagaJob } = retryStepServiceWithPlans({
      [`${ZONE_ID}:bridge:jobs:plan:${inventoryPlanId}`]: makeFailedPlanJson(
        inventoryPlanId,
        'inventory_collection',
        2_000,
      ),
    });

    await expect(service.retryCommissioningStep(ZONE_ID, DEVICE_ID)).rejects.toBeInstanceOf(NotFoundException);
    expect(evalCmd).not.toHaveBeenCalled();
    expect(enqueueSagaJob).not.toHaveBeenCalled();
    expect(prisma.server.update).not.toHaveBeenCalled();
  });

  it('rejects when the device is not in FAILED lifecycle state', async () => {
    const { service } = makeMutationService({ serverLifecycle: ServerLifecycleStatus.INVENTORY });
    await expect(service.retryCommissioningStep(ZONE_ID, DEVICE_ID)).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects when no saga plan is found in Redis', async () => {
    const { service, redis } = makeMutationService({ serverLifecycle: ServerLifecycleStatus.FAILED });
    redis.scan.mockResolvedValueOnce(['0', []]);

    await expect(service.retryCommissioningStep(ZONE_ID, DEVICE_ID)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects when the plan has no failed step (already reset)', async () => {
    const planKey = `${ZONE_ID}:bridge:jobs:plan:${PLAN_ID}`;
    const { service, redis, zctrlQueueService } = makeMutationService({
      serverLifecycle: ServerLifecycleStatus.FAILED,
    });
    redis.scan.mockResolvedValueOnce(['0', [planKey]]);
    redis.get.mockResolvedValueOnce(makePlanJson());
    (redis as Record<string, unknown>).eval = vi.fn(async () => 0);
    const mockQueue = { getJob: vi.fn(async () => null), getJobs: vi.fn(async () => []) };
    zctrlQueueService.getLifecycleQueue.mockReturnValue(mockQueue);

    await expect(service.retryCommissioningStep(ZONE_ID, DEVICE_ID)).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('CommissioningService pollEnrichmentStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(enrichmentJob());
  });
  afterEach(() => vi.restoreAllMocks());

  const PLAN_ID = ENRICH_JOB_ID;

  it('returns pending when no plan exists yet and the job started inside the grace window', async () => {
    const { service, redis } = makeMutationService();
    redis.get.mockResolvedValueOnce(null);

    await expect(service.pollEnrichmentStatus(ZONE_ID, PLAN_ID)).resolves.toEqual({ status: 'pending', error: null });
  });

  it('returns expired when no plan exists and the job started before the grace window', async () => {
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(
      enrichmentJob({ createdAt: new Date(Date.now() - 60 * 60 * 1000) }),
    );
    const { service, redis } = makeMutationService();
    redis.get.mockResolvedValueOnce(null);

    await expect(service.pollEnrichmentStatus(ZONE_ID, PLAN_ID)).resolves.toEqual({ status: 'expired', error: null });
  });

  it('404s a plan id that names no lifecycle job before reading redis', async () => {
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(null);
    const { service, redis } = makeMutationService();

    await expect(service.pollEnrichmentStatus(ZONE_ID, PLAN_ID)).rejects.toBeInstanceOf(NotFoundException);
    expect(redis.get).not.toHaveBeenCalled();
  });

  it('404s a job of another zone and a job that is not an enrichment job', async () => {
    const { service } = makeMutationService();

    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(enrichmentJob({ zoneId: 'other-zone' }));
    await expect(service.pollEnrichmentStatus(ZONE_ID, PLAN_ID)).rejects.toBeInstanceOf(NotFoundException);

    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(enrichmentJob({ jobType: JobType.Provision }));
    await expect(service.pollEnrichmentStatus(ZONE_ID, PLAN_ID)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('returns expired when the plan was cancelled', async () => {
    const { service, redis } = makeMutationService();
    redis.get.mockResolvedValueOnce(JSON.stringify({ plan_id: PLAN_ID, status: 'cancelled' }));

    await expect(service.pollEnrichmentStatus(ZONE_ID, PLAN_ID)).resolves.toEqual({ status: 'expired', error: null });
  });

  it('reports the failed step of a cancelled plan instead of expired', async () => {
    const { service, redis } = makeMutationService();
    redis.get.mockResolvedValueOnce(
      JSON.stringify({
        plan_id: PLAN_ID,
        status: 'cancelled',
        steps: [{ step_name: 'validate_ipmi', status: 'failed', error: 'IPMI credential validation failed' }],
      }),
    );

    await expect(service.pollEnrichmentStatus(ZONE_ID, PLAN_ID)).resolves.toEqual({
      status: 'failed',
      error: 'IPMI credential validation failed',
    });
  });

  it('returns unknown (not pending, not a 500) when the stored plan is corrupt non-JSON', async () => {
    const { service, redis } = makeMutationService();
    redis.get.mockResolvedValueOnce('}not json{');

    await expect(service.pollEnrichmentStatus(ZONE_ID, PLAN_ID)).resolves.toEqual({ status: 'unknown', error: null });
  });

  it('returns unknown when the stored plan does not match the plan schema', async () => {
    const { service, redis } = makeMutationService();
    redis.get.mockResolvedValueOnce(JSON.stringify({ plan_id: PLAN_ID, steps: 'not-a-list' }));

    await expect(service.pollEnrichmentStatus(ZONE_ID, PLAN_ID)).resolves.toEqual({ status: 'unknown', error: null });
  });

  it('reads a settled job row as the authority when the plan is gone', async () => {
    const { service, redis } = makeMutationService();
    redis.get.mockResolvedValue(null);

    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(
      enrichmentJob({ phase: LifecycleJobPhase.COMPLETED, createdAt: new Date(Date.now() - 60 * 60 * 1000) }),
    );
    await expect(service.pollEnrichmentStatus(ZONE_ID, PLAN_ID)).resolves.toEqual({ status: 'complete', error: null });

    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(
      enrichmentJob({ phase: LifecycleJobPhase.FAILED, error: 'wait_for_dhcp_offer: PXE-111' }),
    );
    await expect(service.pollEnrichmentStatus(ZONE_ID, PLAN_ID)).resolves.toEqual({
      status: 'failed',
      error: 'wait_for_dhcp_offer: PXE-111',
    });
  });

  it('reports failed with the failed step error when a saga step failed', async () => {
    const { service, redis } = makeMutationService();
    redis.get.mockResolvedValueOnce(
      JSON.stringify({
        plan_id: PLAN_ID,
        status: 'running',
        steps: [
          { step_name: 'redfish_reliable_boot', status: 'complete' },
          { step_name: 'validate_ipmi', status: 'failed', error: 'IPMI credential validation failed' },
        ],
      }),
    );

    await expect(service.pollEnrichmentStatus(ZONE_ID, PLAN_ID)).resolves.toEqual({
      status: 'failed',
      error: 'IPMI credential validation failed',
    });
  });

  it('reports complete when the plan completed with no failed step', async () => {
    const { service, redis } = makeMutationService();
    redis.get.mockResolvedValueOnce(
      JSON.stringify({
        plan_id: PLAN_ID,
        status: 'complete',
        steps: [{ step_name: 'validate_ipmi', status: 'complete' }],
      }),
    );

    await expect(service.pollEnrichmentStatus(ZONE_ID, PLAN_ID)).resolves.toEqual({ status: 'complete', error: null });
  });

  it('reads the zone-scoped plan key for the given plan id', async () => {
    const { service, redis } = makeMutationService();
    redis.get.mockResolvedValueOnce(null);

    await service.pollEnrichmentStatus(ZONE_ID, PLAN_ID);

    expect(redis.get).toHaveBeenCalledWith(`${ZONE_ID}:bridge:jobs:plan:${PLAN_ID}`);
  });

  it('returns expired when a running plan has been in flight past the grace window', async () => {
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(
      enrichmentJob({ createdAt: new Date(Date.now() - 25 * 60 * 1_000) }),
    );
    const { service, redis } = makeMutationService();
    redis.get.mockResolvedValueOnce(JSON.stringify({ plan_id: PLAN_ID, status: 'running', steps: [] }));

    await expect(service.pollEnrichmentStatus(ZONE_ID, PLAN_ID)).resolves.toEqual({ status: 'expired', error: null });
  });

  it('keeps a running plan pending while still inside the grace window', async () => {
    const { service, redis } = makeMutationService();
    redis.get.mockResolvedValueOnce(JSON.stringify({ plan_id: PLAN_ID, status: 'running', steps: [] }));

    await expect(service.pollEnrichmentStatus(ZONE_ID, PLAN_ID)).resolves.toEqual({ status: 'pending', error: null });
  });
});

describe('CommissioningService cancelEnrichment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(enrichmentJob());
  });
  afterEach(() => vi.restoreAllMocks());

  const PLAN_ID = ENRICH_JOB_ID;

  it('sweeps BOTH the lifecycle and collection queues for the enrich plan id', async () => {
    const lifecycleJob = {
      id: 'life-1',
      data: { plan_id: PLAN_ID, device_id: ZONE_ID, saga_name: 'enrich_via_pxe' },
      getState: vi.fn(async () => 'delayed'),
      discard: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    };
    const collectionJob = {
      id: 'coll-1',
      data: { device_id: PLAN_ID, plan_id: 'inner-uuid', job_id: PLAN_ID },
      getState: vi.fn(async () => 'delayed'),
      discard: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    };
    const { service, zctrlQueueService } = makeMutationService({
      queueJobs: [lifecycleJob],
      collectionJobs: [collectionJob],
    });

    const result = await service.cancelEnrichment(ZONE_ID, PLAN_ID);

    expect(zctrlQueueService.getLifecycleQueue).toHaveBeenCalledWith(ZONE_ID);
    expect(zctrlQueueService.getCollectionQueue).toHaveBeenCalledWith(ZONE_ID);
    expect(lifecycleJob.remove).toHaveBeenCalledTimes(1);
    expect(collectionJob.remove).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
  });

  it('discards (not removes) an ACTIVE collection job it cannot remove', async () => {
    const collectionJob = {
      id: 'coll-active',
      data: { plan_id: PLAN_ID },
      getState: vi.fn(async () => 'active'),
      discard: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    };
    const { service } = makeMutationService({ collectionJobs: [collectionJob] });

    await service.cancelEnrichment(ZONE_ID, PLAN_ID);

    expect(collectionJob.discard).toHaveBeenCalledTimes(1);
    expect(collectionJob.remove).not.toHaveBeenCalled();
  });

  it('leaves unrelated jobs (different plan id) untouched', async () => {
    const otherJob = {
      id: 'other',
      data: { device_id: 'some-other-device', plan_id: 'unrelated' },
      getState: vi.fn(async () => 'delayed'),
      discard: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    };
    const { service } = makeMutationService({ queueJobs: [otherJob], collectionJobs: [otherJob] });

    await service.cancelEnrichment(ZONE_ID, PLAN_ID);

    expect(otherJob.remove).not.toHaveBeenCalled();
    expect(otherJob.discard).not.toHaveBeenCalled();
  });

  it('records the cancel as an aborted lifecycle job so the attempts list settles it', async () => {
    const { service, eventBus, lifecycleInbound } = makeMutationService();

    await service.cancelEnrichment(ZONE_ID, PLAN_ID);

    expect(lifecycleInbound.recordPlanCancelled).toHaveBeenCalledWith(PLAN_ID, 'Cancelled by operator');
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('records the cancel of an enrichment job that has not dispatched yet', async () => {
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(
      enrichmentJob({ phase: LifecycleJobPhase.REQUESTED }),
    );
    const { service, lifecycleInbound } = makeMutationService();

    await service.cancelEnrichment(ZONE_ID, PLAN_ID);

    expect(lifecycleInbound.recordPlanCancelled).toHaveBeenCalledWith(PLAN_ID, 'Cancelled by operator');
  });

  it('marks a live Redis enrich plan cancelled with a conditional KEEPTTL write', async () => {
    const { service, redis } = makeMutationService();
    redis.get.mockResolvedValueOnce(JSON.stringify({ plan_id: PLAN_ID, status: 'running', steps: [] }));

    await service.cancelEnrichment(ZONE_ID, PLAN_ID);

    const setCall = redis.eval.mock.calls.find(([, , key]) => key === `${ZONE_ID}:bridge:jobs:plan:${PLAN_ID}`);
    expect(setCall).toBeDefined();
    expect(setCall?.[0]).toContain('KEEPTTL');
    expect(setCall?.[4]).toContain('"status":"cancelled"');
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('404s a plan id that is not an enrichment job of this zone without touching redis or the queues', async () => {
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(enrichmentJob({ zoneId: 'other-zone' }));
    const { service, redis, zctrlQueueService } = makeMutationService();

    await expect(service.cancelEnrichment(ZONE_ID, PLAN_ID)).rejects.toBeInstanceOf(NotFoundException);
    expect(redis.get).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
    expect(zctrlQueueService.getLifecycleQueue).not.toHaveBeenCalled();
  });

  it('404s a device id, so a real commissioning saga cannot be cancelled through the enrich endpoint', async () => {
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(null);
    const { service, redis } = makeMutationService();

    await expect(service.cancelEnrichment(ZONE_ID, DEVICE_ID)).rejects.toBeInstanceOf(NotFoundException);
    expect(redis.set).not.toHaveBeenCalled();
  });
});

describe('CommissioningService softDeleteCommissioningDevice (via cancelCommissioning)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('invalidates secrets inside the tx and soft-deletes interfaces + IPs', async () => {
    const { service, prisma, tx, deviceSecretService, eventEmitter, eventBus } = makeMutationService({
      interfaceRows: [{ id: 'iface-1' }, { id: 'iface-2' }],
    });

    const result = await service.cancelCommissioning(ZONE_ID, DEVICE_ID);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.ipAddress.updateMany).toHaveBeenCalledWith({
      where: { interfaceId: { in: ['iface-1', 'iface-2'] }, deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
    expect(tx.interface.updateMany).toHaveBeenCalledWith({
      where: { deviceId: DEVICE_ID, deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
    expect(tx.device.updateMany).toHaveBeenCalledWith({
      where: { id: DEVICE_ID, deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
    expect(deviceSecretService.invalidateAll).toHaveBeenCalledWith(
      DEVICE_ID,
      expect.objectContaining({ id: USER_ID }),
      'DEVICE_SOFT_DELETED',
      tx,
    );
    expect(tx.job.updateMany).toHaveBeenCalledWith({
      where: {
        id: DEVICE_ID,
        jobType: JobType.Commission,
        status: { in: [JobStatus.Pending, JobStatus.InProgress] },
      },
      data: { status: JobStatus.Failed, error: 'Commissioning discarded' },
    });
    expect(eventEmitter.emitAsync).toHaveBeenCalled();
    expect(eventBus.emit).toHaveBeenCalledWith(
      'lifecycle.failed',
      expect.objectContaining({ jobId: DEVICE_ID, jobType: JobType.Commission, aborted: true }),
    );
    expect(result.success).toBe(true);
  });

  it('emits no lifecycle.failed when the Commission Job had already settled', async () => {
    const { service, tx, eventBus } = makeMutationService();
    tx.job.updateMany.mockResolvedValueOnce({ count: 0 });

    await service.cancelCommissioning(ZONE_ID, DEVICE_ID);

    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it("soft-deletes the discarded device's cables after the device stamp, in the same transaction, freeing its far ports", async () => {
    const { service, tx } = makeMutationService();

    await service.cancelCommissioning(ZONE_ID, DEVICE_ID);

    const [[sql, ports]] = tx.$executeRaw.mock.calls;
    expect(sql.join('')).toContain('UPDATE "Cable"');
    expect(ports.values).toContainEqual([DEVICE_ID]);
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeGreaterThan(
      tx.device.updateMany.mock.invocationCallOrder[0],
    );
  });

  it('rejects cancelling a qualified (INVENTORY) device and tears nothing down', async () => {
    const { service, prisma, eventEmitter, deviceSecretService } = makeMutationService({
      serverLifecycle: ServerLifecycleStatus.INVENTORY,
    });

    await expect(service.cancelCommissioning(ZONE_ID, DEVICE_ID)).rejects.toBeInstanceOf(ConflictException);

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(deviceSecretService.invalidateAll).not.toHaveBeenCalled();
    expect(eventEmitter.emitAsync).not.toHaveBeenCalled();
  });

  it('cancels a FAILED device (a terminal-but-not-qualified state stays cancellable)', async () => {
    const { service, eventEmitter } = makeMutationService({ serverLifecycle: ServerLifecycleStatus.FAILED });
    const result = await service.cancelCommissioning(ZONE_ID, DEVICE_ID);
    expect(result.success).toBe(true);
    expect(eventEmitter.emitAsync).toHaveBeenCalled();
  });

  it('removes a waiting zone-controller job but discards (cannot remove) an active one', async () => {
    const waiting = {
      id: 'job-waiting',
      data: { device_id: DEVICE_ID },
      getState: vi.fn(async () => 'waiting'),
      remove: vi.fn(async () => undefined),
      discard: vi.fn(async () => undefined),
    };
    const active = {
      id: 'job-active',
      data: { device_id: DEVICE_ID },
      getState: vi.fn(async () => 'active'),
      remove: vi.fn(async () => undefined),
      discard: vi.fn(async () => undefined),
    };
    const other = {
      id: 'job-other',
      data: { device_id: 'some-other-device' },
      getState: vi.fn(async () => 'waiting'),
      remove: vi.fn(async () => undefined),
      discard: vi.fn(async () => undefined),
    };
    const { service } = makeMutationService({ queueJobs: [waiting, active, other] });

    await service.cancelCommissioning(ZONE_ID, DEVICE_ID);

    expect(waiting.remove).toHaveBeenCalledTimes(1);
    expect(waiting.discard).not.toHaveBeenCalled();
    expect(active.discard).toHaveBeenCalledTimes(1);
    expect(active.remove).not.toHaveBeenCalled();
    expect(other.remove).not.toHaveBeenCalled();
    expect(other.discard).not.toHaveBeenCalled();
  });

  it("deletes every key under the cancelled device's zone-prefixed namespace", async () => {
    const { service, redis } = makeMutationService();
    const keys = [`${ZONE_ID}:device:${DEVICE_ID}:secrets:bmc:user`, `${ZONE_ID}:device:${DEVICE_ID}:telemetry`];
    redis.scan.mockImplementation(
      async (...args: unknown[]): Promise<[string, string[]]> =>
        args[2] === `${ZONE_ID}:device:${DEVICE_ID}:*` ? ['0', keys] : ['0', []],
    );

    await service.cancelCommissioning(ZONE_ID, DEVICE_ID);

    expect(redis.del).toHaveBeenCalledWith(...keys);
  });

  it('sweeps the device namespace only after the SoftDeleted teardown has finished', async () => {
    const { service, redis, eventEmitter } = makeMutationService();
    const order: string[] = [];
    eventEmitter.emitAsync.mockImplementation(async () => {
      order.push('teardown');
      return [];
    });
    redis.scan.mockImplementation(async (...args: unknown[]): Promise<[string, string[]]> => {
      if (args[2] === `${ZONE_ID}:device:${DEVICE_ID}:*`) order.push('sweep');
      return ['0', []];
    });

    await service.cancelCommissioning(ZONE_ID, DEVICE_ID);

    expect(order).toEqual(['teardown', 'sweep']);
  });

  it('still cancels when the Redis namespace sweep fails', async () => {
    const { service, redis } = makeMutationService();
    redis.scan.mockImplementation(async (...args: unknown[]): Promise<[string, string[]]> => {
      if (args[2] === `${ZONE_ID}:device:${DEVICE_ID}:*`) throw new Error('redis down');
      return ['0', []];
    });

    await expect(service.cancelCommissioning(ZONE_ID, DEVICE_ID)).resolves.toMatchObject({ success: true });
  });

  it('is an idempotent no-op when the device is already soft-deleted', async () => {
    const { service, tx, deviceSecretService, eventEmitter, redis } = makeMutationService({ claimedCount: 0 });

    const result = await service.cancelCommissioning(ZONE_ID, DEVICE_ID);

    expect(tx.device.updateMany).toHaveBeenCalledWith({
      where: { id: DEVICE_ID, deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
    expect(tx.job.updateMany).not.toHaveBeenCalled();
    expect(deviceSecretService.invalidateAll).not.toHaveBeenCalled();
    expect(eventEmitter.emitAsync).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
  });
});

describe('CommissioningService enrichDevice', () => {
  beforeEach(() => vi.clearAllMocks());

  const req = { bmcIp: '10.0.0.5', bmcUsername: 'admin', bmcPassword: 'secret' };

  it('seals creds ephemerally under the lifecycle job id the dispatch mints and returns that id as the plan', async () => {
    const { service, deviceSecretService, zctrlEnrichmentService } = makeMutationService();

    const result = await service.enrichDevice(ZONE_ID, req);

    expect(zctrlEnrichmentService.startEnrichment).toHaveBeenCalledWith(
      ZONE_ID,
      req.bmcIp,
      expect.any(Function),
      undefined,
    );
    expect(deviceSecretService.sealEphemeral).toHaveBeenCalledWith(
      ZONE_ID,
      ENRICH_JOB_ID,
      expect.anything(),
      expect.anything(),
      { user: 'admin', pass: 'secret' },
      expect.objectContaining({ id: USER_ID }),
    );
    expect(result).toEqual({ success: true, planId: ENRICH_JOB_ID });
  });

  it('forwards the chosen live OS to the enrich dispatch', async () => {
    const { service, zctrlEnrichmentService } = makeMutationService();

    await service.enrichDevice(ZONE_ID, { ...req, liveOs: 'brokkr-live-light' });

    expect(zctrlEnrichmentService.startEnrichment).toHaveBeenCalledWith(
      ZONE_ID,
      req.bmcIp,
      expect.any(Function),
      'brokkr-live-light',
    );
  });

  it('throws ServiceUnavailableException when the zone is not enrolled (seal fails inside the dispatch)', async () => {
    const { service, deviceSecretService } = makeMutationService();
    deviceSecretService.sealEphemeral.mockRejectedValueOnce(new SecretStorageUnavailableError('zone not enrolled'));

    await expect(service.enrichDevice(ZONE_ID, req)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('rethrows a non-secret error from the zone-controller enqueue', async () => {
    const { service, zctrlEnrichmentService } = makeMutationService();
    zctrlEnrichmentService.startEnrichment.mockRejectedValueOnce(new Error('queue down'));

    await expect(service.enrichDevice(ZONE_ID, req)).rejects.toThrow('queue down');
  });
});

describe('CommissioningService validateCommissioning', () => {
  beforeEach(() => vi.clearAllMocks());

  const validInput = { bmcMac: 'AA:BB:CC:DD:EE:01', bmcIp: '10.0.0.5', bmcUsername: 'admin', bmcPassword: 'secret' };

  it('throws BadRequestException on an empty device list', async () => {
    const { service } = makeMutationService();
    await expect(service.validateCommissioning(ZONE_ID, [])).rejects.toBeInstanceOf(BadRequestException);
  });

  it('reports missing credentials without sealing or dispatching', async () => {
    const { service, deviceSecretService, zctrlPowerControlService } = makeMutationService();
    const result = await service.validateCommissioning(ZONE_ID, [
      { bmcMac: 'AA:BB:CC:DD:EE:01', bmcIp: '10.0.0.5' } as never,
    ]);
    expect(result.ipmiTestResults[0].success).toBe(false);
    expect(result.ipmiTestResults[0].message).toContain('credentials missing');
    expect(deviceSecretService.sealEphemeral).not.toHaveBeenCalled();
    expect(zctrlPowerControlService.checkPowerStatus).not.toHaveBeenCalled();
  });

  it('reports a missing BMC IP', async () => {
    const { service, zctrlPowerControlService } = makeMutationService();
    const result = await service.validateCommissioning(ZONE_ID, [
      { bmcMac: 'AA:BB:CC:DD:EE:01', bmcUsername: 'admin', bmcPassword: 'secret' } as never,
    ]);
    expect(result.ipmiTestResults[0].success).toBe(false);
    expect(result.ipmiTestResults[0].message).toContain('IP address is required');
    expect(zctrlPowerControlService.checkPowerStatus).not.toHaveBeenCalled();
  });

  it('passes when the power_status job completes', async () => {
    const { service, deviceSecretService, zctrlPowerControlService } = makeMutationService();
    const result = await service.validateCommissioning(ZONE_ID, [validInput as never]);
    expect(deviceSecretService.sealEphemeral).toHaveBeenCalledOnce();
    expect(zctrlPowerControlService.checkPowerStatus).toHaveBeenCalledWith(
      ZONE_ID,
      validInput.bmcIp,
      expect.anything(),
      expect.any(String),
    );
    expect(result.ipmiTestResults[0].success).toBe(true);
    expect(result.successfulTests).toBe(1);
  });

  it('fails when the power_status job does not complete', async () => {
    const { service, zctrlPowerControlService } = makeMutationService();
    zctrlPowerControlService.waitForJobCompletion.mockResolvedValueOnce('failed');
    const result = await service.validateCommissioning(ZONE_ID, [validInput as never]);
    expect(result.ipmiTestResults[0].success).toBe(false);
    expect(result.ipmiTestResults[0].message).toContain('IPMI validation failed');
  });

  it('reports a seal failure (zone not enrolled) as a validation failure, not a throw', async () => {
    const { service, deviceSecretService, zctrlPowerControlService } = makeMutationService();
    deviceSecretService.sealEphemeral.mockRejectedValueOnce(new SecretStorageUnavailableError('not enrolled'));
    const result = await service.validateCommissioning(ZONE_ID, [validInput as never]);
    expect(result.ipmiTestResults[0].success).toBe(false);
    expect(result.ipmiTestResults[0].message).toContain('Cannot validate');
    expect(zctrlPowerControlService.checkPowerStatus).not.toHaveBeenCalled();
  });
});

describe('CommissioningService scanZoneManagementSubnets', () => {
  beforeEach(() => vi.clearAllMocks());

  it('fans out one scan per MANAGEMENT subnet and stores the scan session', async () => {
    const { service, zctrlNetworkScanService, redis } = makeMutationService({
      managementSubnets: ['10.0.0.0/24', '10.0.1.0/24'],
    });

    const result = await service.scanZoneManagementSubnets(ZONE_ID);

    expect(zctrlNetworkScanService.startScan).toHaveBeenCalledTimes(2);
    expect(redis.set).toHaveBeenCalledOnce();
    expect(result.subnets).toEqual(['10.0.0.0/24', '10.0.1.0/24']);
    expect(result.sessionId).toMatch(/^scan-session-/);
  });

  it('stamps the session with the hub start time', async () => {
    const { service, redis } = makeMutationService({ managementSubnets: ['10.0.0.0/24'] });
    const before = Date.now();

    await service.scanZoneManagementSubnets(ZONE_ID);

    const [, stored] = redis.set.mock.calls[0] ?? [];
    expect(typeof stored).toBe('string');
    expect(JSON.parse(String(stored)).startedAtMs).toBeGreaterThanOrEqual(before);
  });

  it('throws BadRequestException when the zone has no MANAGEMENT subnets', async () => {
    const { service, zctrlNetworkScanService } = makeMutationService({ managementSubnets: [] });
    await expect(service.scanZoneManagementSubnets(ZONE_ID)).rejects.toBeInstanceOf(BadRequestException);
    expect(zctrlNetworkScanService.startScan).not.toHaveBeenCalled();
  });

  it('scans a normalized subnet override that lies within a MANAGEMENT prefix of the zone', async () => {
    const { service, prisma, zctrlNetworkScanService } = makeMutationService();
    prisma.$queryRaw.mockResolvedValueOnce([{ normalized: '192.168.1.0/24', contained: true }]);

    const result = await service.scanZoneManagementSubnets(ZONE_ID, ['192.168.1.2/24']);

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(zctrlNetworkScanService.startScan).toHaveBeenCalledExactlyOnceWith(ZONE_ID, '192.168.1.0/24');
    expect(result.subnets).toEqual(['192.168.1.0/24']);
  });

  it('rejects a subnet override outside the MANAGEMENT prefixes of the zone before any scan starts', async () => {
    const { service, prisma, zctrlNetworkScanService, redis } = makeMutationService();
    prisma.$queryRaw
      .mockResolvedValueOnce([{ normalized: '10.66.0.0/24', contained: true }])
      .mockResolvedValueOnce([{ normalized: '192.0.2.0/24', contained: false }]);

    const scan = service.scanZoneManagementSubnets(ZONE_ID, ['10.66.0.0/24', '192.0.2.0/24']);

    await expect(scan).rejects.toBeInstanceOf(BadRequestException);
    await expect(scan).rejects.toThrow(/192\.0\.2\.0\/24/);

    expect(zctrlNetworkScanService.startScan).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });
});

describe('CommissioningService getCommissioningProgress', () => {
  beforeEach(() => vi.clearAllMocks());

  const makeProgressDevice = (over: Record<string, unknown> = {}) => ({
    id: DEVICE_ID,
    status: DeviceStatus.PLANNED,
    zoneId: ZONE_ID,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-02T00:00:00Z'),
    systemSerial: 'SN-1',
    server: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING },
    jobs: [{ status: JobStatus.Completed }],
    interfaces: [
      {
        type: InterfaceType.IPMI_BMC,
        macAddress: 'aa:bb:cc:dd:ee:01',
        mgmtOnly: true,
        ipAddresses: [{ address: '10.0.0.5/24' }],
      },
      {
        type: InterfaceType.ETHERNET_1G,
        macAddress: 'aa:bb:cc:dd:ee:02',
        mgmtOnly: false,
        ipAddresses: [{ address: '10.0.1.5/24' }],
      },
    ],
    ...over,
  });

  it('derives bmc/nic identifiers (mask stripped) and reflects an online zone', async () => {
    const { service } = makeMutationService({ progressDevices: [makeProgressDevice()] });
    const result = await service.getCommissioningProgress(ZONE_ID);

    expect(result.success).toBe(true);
    expect(result.data).toHaveLength(1);
    const item = result.data[0];
    expect(item.bmcMac).toBe('aa:bb:cc:dd:ee:01');
    expect(item.bmcIp).toBe('10.0.0.5');
    expect(item.nicMac).toBe('aa:bb:cc:dd:ee:02');
    expect(item.nicIp).toBe('10.0.1.5');
    expect(item.zoneOnline).toBe(true);
    expect(item.lifecycleFailed).toBe(false);
    expect(item.lifecycleQualified).toBe(false);
    expect(item.sagaSteps).toEqual([]);
  });

  it('shows the NIC that has a MAC when a row without one comes first', async () => {
    const device = makeProgressDevice({
      interfaces: [
        {
          type: InterfaceType.IPMI_BMC,
          macAddress: null,
          mgmtOnly: true,
          ipAddresses: [{ address: '192.168.105.14/24' }],
        },
        {
          type: InterfaceType.ETHERNET_1G,
          macAddress: null,
          mgmtOnly: false,
          ipAddresses: [{ address: '192.168.200.100/24' }],
        },
        { type: InterfaceType.ETHERNET_1G, macAddress: '52:54:00:da:00:05', mgmtOnly: false, ipAddresses: [] },
      ],
    });
    const { service } = makeMutationService({ progressDevices: [device] });
    const result = await service.getCommissioningProgress(ZONE_ID);

    expect(result.data[0].bmcMac).toBeNull();
    expect(result.data[0].bmcIp).toBe('192.168.105.14');
    expect(result.data[0].nicMac).toBe('52:54:00:da:00:05');
    expect(result.data[0].nicIp).toBeNull();
  });

  it('prefers the NIC that has both a MAC and an address over one with a MAC alone', async () => {
    const device = makeProgressDevice({
      interfaces: [
        { type: InterfaceType.IPMI_BMC, macAddress: 'aa:bb:cc:dd:ee:01', mgmtOnly: true, ipAddresses: [] },
        { type: InterfaceType.ETHERNET_1G, macAddress: '52:54:00:da:00:05', mgmtOnly: false, ipAddresses: [] },
        {
          type: InterfaceType.ETHERNET_1G,
          macAddress: '52:54:00:da:00:06',
          mgmtOnly: false,
          ipAddresses: [{ address: '192.168.200.104/24' }],
        },
      ],
    });
    const { service } = makeMutationService({ progressDevices: [device] });
    const result = await service.getCommissioningProgress(ZONE_ID);

    expect(result.data[0].nicMac).toBe('52:54:00:da:00:06');
    expect(result.data[0].nicIp).toBe('192.168.200.104');
  });

  it('reports the IPv4 host for bmc and nic when an interface is dual-stack with v6 first', async () => {
    const device = makeProgressDevice({
      interfaces: [
        {
          type: InterfaceType.IPMI_BMC,
          macAddress: 'aa:bb:cc:dd:ee:01',
          mgmtOnly: true,
          ipAddresses: [{ address: '2001:db8:0:51::10/64' }, { address: '10.0.0.5/24' }],
        },
        {
          type: InterfaceType.ETHERNET_1G,
          macAddress: 'aa:bb:cc:dd:ee:02',
          mgmtOnly: false,
          ipAddresses: [{ address: '2001:db8:0:51::20/64' }, { address: '10.0.1.5/24' }],
        },
      ],
    });
    const { service } = makeMutationService({ progressDevices: [device] });
    const result = await service.getCommissioningProgress(ZONE_ID);

    expect(result.data[0].bmcIp).toBe('10.0.0.5');
    expect(result.data[0].nicIp).toBe('10.0.1.5');
  });

  it('falls back to the IPv6 host when the bmc has no IPv4 address', async () => {
    const device = makeProgressDevice({
      interfaces: [
        {
          type: InterfaceType.IPMI_BMC,
          macAddress: 'aa:bb:cc:dd:ee:01',
          mgmtOnly: true,
          ipAddresses: [{ address: '2001:db8:0:51::10/64' }],
        },
      ],
    });
    const { service } = makeMutationService({ progressDevices: [device] });
    const result = await service.getCommissioningProgress(ZONE_ID);

    expect(result.data[0].bmcIp).toBe('2001:db8:0:51::10');
  });

  it('selects every live address per interface so a v4 behind a v6 is not cut off', async () => {
    const { service, prisma } = makeMutationService({ progressDevices: [makeProgressDevice()] });
    await service.getCommissioningProgress(ZONE_ID);

    expect(prisma.device.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          interfaces: expect.objectContaining({
            select: expect.objectContaining({
              ipAddresses: { where: { deletedAt: null }, select: { address: true } },
            }),
          }),
        }),
      }),
    );
  });

  it('marks the zone offline when no ZoneStatus row is online', async () => {
    const { service } = makeMutationService({
      progressDevices: [makeProgressDevice()],
      zoneStatuses: [{ isOnline: false }],
    });
    const result = await service.getCommissioningProgress(ZONE_ID);
    expect(result.data[0].zoneOnline).toBe(false);
  });

  it('flags FAILED and INVENTORY lifecycle states', async () => {
    const failed = makeProgressDevice({ id: 'dev-failed', server: { lifecycleStatus: ServerLifecycleStatus.FAILED } });
    const qualified = makeProgressDevice({
      id: 'dev-inv',
      server: { lifecycleStatus: ServerLifecycleStatus.INVENTORY },
    });
    const { service } = makeMutationService({ progressDevices: [failed, qualified] });
    const result = await service.getCommissioningProgress(ZONE_ID);
    expect(result.data.find((d) => d.deviceId === 'dev-failed')?.lifecycleFailed).toBe(true);
    expect(result.data.find((d) => d.deviceId === 'dev-inv')?.lifecycleQualified).toBe(true);
  });

  it('reads neither durable marker while a retried commission job is pending or in progress', async () => {
    const retried = makeProgressDevice({
      id: 'dev-retried',
      server: { lifecycleStatus: ServerLifecycleStatus.FAILED },
      jobs: [{ status: JobStatus.Pending }],
    });
    const running = makeProgressDevice({
      id: 'dev-running',
      server: { lifecycleStatus: ServerLifecycleStatus.INVENTORY },
      jobs: [{ status: JobStatus.InProgress }],
    });
    const { service } = makeMutationService({ progressDevices: [retried, running] });
    const result = await service.getCommissioningProgress(ZONE_ID);
    for (const item of result.data) {
      expect(item.lifecycleFailed).toBe(false);
      expect(item.lifecycleQualified).toBe(false);
    }
  });

  it('reads the durable markers when the device has no commission job row', async () => {
    const failed = makeProgressDevice({ server: { lifecycleStatus: ServerLifecycleStatus.FAILED }, jobs: [] });
    const { service } = makeMutationService({ progressDevices: [failed] });
    const result = await service.getCommissioningProgress(ZONE_ID);
    expect(result.data[0].lifecycleFailed).toBe(true);
  });

  it('treats a device with no Server row (pre-qualify) as neither failed nor qualified', async () => {
    const { service } = makeMutationService({ progressDevices: [makeProgressDevice({ server: null })] });
    const result = await service.getCommissioningProgress(ZONE_ID);
    expect(result.data[0].lifecycleFailed).toBe(false);
    expect(result.data[0].lifecycleQualified).toBe(false);
  });

  it('returns an empty list when no commissioning devices exist', async () => {
    const { service } = makeMutationService({ progressDevices: [] });
    const result = await service.getCommissioningProgress(ZONE_ID);
    expect(result.success).toBe(true);
    expect(result.data).toEqual([]);
  });

  it('counts a retry once although its marker sits on every phase plan', async () => {
    const { service, redis } = makeMutationService({ progressDevices: [makeProgressDevice()] });
    const marker = (startedAt: number) => ({
      step_name: 'cancelled_attempt',
      operation: 'Cancelled attempt',
      status: 'cancelled',
      started_at: startedAt,
      completed_at: startedAt,
      error: null,
    });
    const plans = [
      {
        plan_id: DEVICE_ID,
        device_id: DEVICE_ID,
        job_class: 'commission',
        status: 'complete',
        created_at: 1_700_000_000,
        steps: [marker(1_700_000_500)],
      },
      {
        plan_id: 'prov-1',
        device_id: DEVICE_ID,
        job_class: 'provision',
        status: 'complete',
        created_at: 1_700_000_100,
        steps: [marker(1_700_000_500), marker(1_700_000_900)],
      },
      {
        plan_id: 'deprov-1',
        device_id: DEVICE_ID,
        job_class: 'deprovision',
        status: 'complete',
        created_at: 1_700_000_200,
        steps: [marker(1_700_000_500), marker(1_700_000_900)],
      },
    ];
    redis.scan.mockResolvedValue(['0', plans.map((plan) => `${ZONE_ID}:bridge:jobs:plan:${plan.plan_id}`)]);
    redis.pipeline.mockReturnValue({
      get: vi.fn(),
      exec: vi.fn(async () => plans.map((plan) => [null, JSON.stringify(plan)])),
    });

    const result = await service.getCommissioningProgress(ZONE_ID);

    expect(result.data[0].cancelledAttempts).toBe(2);
    expect(result.data[0].sagaSteps).toEqual([]);
  });

  it('carries each step deadline through and counts the cancelled attempts out of the step list', async () => {
    const { service, redis } = makeMutationService({ progressDevices: [makeProgressDevice()] });
    const plan = {
      plan_id: DEVICE_ID,
      device_id: DEVICE_ID,
      job_class: 'commission',
      status: 'running',
      created_at: 1_700_000_000,
      steps: [
        { step_name: 'cancelled_attempt', operation: 'Cancelled attempt', status: 'cancelled', error: null },
        { step_name: 'verify_power_on', status: 'complete', started_at: 1_700_000_001, completed_at: 1_700_000_002 },
        {
          step_name: 'wait_for_dhcp_offer',
          operation: 'Wait for a DHCP request',
          status: 'running',
          started_at: 1_700_000_003,
          result: { deadline_at_ms: 1_700_000_183_000, budget_ms: 180_000 },
        },
        { step_name: 'wait_for_brokkr_live', status: 'pending', deadline_at_ms: 1_700_001_800_000 },
        {
          step_name: 'phone_home',
          operation: 'Wait for phone home',
          status: 'failed',
          error: 'ONB-02 The installed OS never phoned home within 30m 0s',
          result: {
            deadline_at_ms: 1_700_003_600_000,
            budget_ms: 1_800_000,
            reason: { code: 'ONB-02', stage: null, detail: 'The installed OS never phoned home within 30m 0s' },
          },
        },
      ],
    };
    redis.scan.mockResolvedValue(['0', [`${ZONE_ID}:bridge:jobs:plan:${DEVICE_ID}`]]);
    redis.pipeline.mockReturnValue({ get: vi.fn(), exec: vi.fn(async () => [[null, JSON.stringify(plan)]]) });

    const result = await service.getCommissioningProgress(ZONE_ID);

    const item = result.data[0];
    expect(item.cancelledAttempts).toBe(1);
    expect(item.sagaSteps.map((step) => [step.name, step.deadlineAtMs])).toEqual([
      ['verify_power_on', null],
      ['wait_for_dhcp_offer', 1_700_000_183_000],
      ['wait_for_brokkr_live', 1_700_001_800_000],
      ['phone_home', 1_700_003_600_000],
    ]);
    expect(item.sagaSteps[1]).toMatchObject({
      operation: 'Wait for a DHCP request',
      status: 'running',
      phase: 'commission',
      reason: null,
    });
    expect(item.sagaSteps[3]?.reason).toEqual({
      code: 'ONB-02',
      stage: null,
      detail: 'The installed OS never phoned home within 30m 0s',
    });
  });
});

describe('hub plan writes against a concurrent zone controller write', () => {
  beforeEach(() => vi.clearAllMocks());

  const KEY = `${ZONE_ID}:bridge:jobs:plan:${DEVICE_ID}`;
  const stepOf = (name: string, status: string) => ({ step_name: name, operation: name, status });

  function planWith(status: string, steps: ReturnType<typeof stepOf>[]) {
    return JSON.stringify({ plan_id: DEVICE_ID, device_id: DEVICE_ID, job_class: 'commission', status, steps });
  }

  function planStore(mutation: ReturnType<typeof makeMutationService>, initial: string) {
    const store = new Map<string, string>([[KEY, initial]]);
    const state = { beforeEval: [] as Array<() => void>, evalCalls: 0 };
    mutation.redis.scan.mockResolvedValue(['0', [KEY]]);
    mutation.redis.get.mockImplementation(async (key: string) => store.get(key) ?? null);
    mutation.redis.eval.mockImplementation(async (...args: unknown[]) => {
      state.evalCalls += 1;
      state.beforeEval.shift()?.();
      const [, numkeys, key, expected, next] = args;
      if (numkeys !== 1 || typeof key !== 'string' || typeof next !== 'string' || store.get(key) !== expected) {
        return 0;
      }
      store.set(key, next);
      return 1;
    });
    return { store, state };
  }

  it('keeps a step write that lands between the read and the cancel, and still cancels the plan', async () => {
    const mutation = makeMutationService();
    const { store, state } = planStore(mutation, planWith('running', [stepOf('power_on', 'running')]));
    state.beforeEval.push(() => store.set(KEY, planWith('running', [stepOf('power_on', 'complete')])));

    await mutation.service.cancelCommissioning(ZONE_ID, DEVICE_ID);

    const stored = JSON.parse(store.get(KEY) ?? '{}');
    expect(stored.status).toBe('cancelled');
    expect(stored.steps).toEqual([stepOf('power_on', 'complete')]);
    expect(state.evalCalls).toBe(2);
    expect(mutation.redis.set).not.toHaveBeenCalled();
  });

  it('does not cancel a plan that finished between the read and the write', async () => {
    const mutation = makeMutationService();
    const { store, state } = planStore(mutation, planWith('running', [stepOf('power_on', 'running')]));
    const finished = planWith('complete', [stepOf('power_on', 'complete')]);
    state.beforeEval.push(() => store.set(KEY, finished));

    await mutation.service.cancelCommissioning(ZONE_ID, DEVICE_ID);

    expect(store.get(KEY)).toBe(finished);
  });

  it('cancels a failed plan that still has a pending step, which the zone controller may rewind', async () => {
    const mutation = makeMutationService();
    const { store } = planStore(
      mutation,
      planWith('failed', [stepOf('wipe', 'complete'), stepOf('install', 'failed'), stepOf('verify', 'pending')]),
    );

    await mutation.service.cancelCommissioning(ZONE_ID, DEVICE_ID);

    expect(JSON.parse(store.get(KEY) ?? '{}').status).toBe('cancelled');
  });

  it('cancels a failed plan whose last step failed, which the zone controller may rewind', async () => {
    const mutation = makeMutationService();
    const { store } = planStore(
      mutation,
      planWith('failed', [
        stepOf('power_off', 'complete'),
        stepOf('wait_power_off', 'complete'),
        stepOf('verify_power_off', 'failed'),
      ]),
    );

    await mutation.service.cancelCommissioning(ZONE_ID, DEVICE_ID);

    expect(JSON.parse(store.get(KEY) ?? '{}').status).toBe('cancelled');
  });

  it('cancels an enrich plan that changed between the read and the write', async () => {
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(enrichmentJob());
    const mutation = makeMutationService();
    const enrichKey = `${ZONE_ID}:bridge:jobs:plan:${ENRICH_JOB_ID}`;
    const initial = JSON.stringify({ plan_id: ENRICH_JOB_ID, status: 'running', steps: [stepOf('wait', 'running')] });
    const store = new Map<string, string>([[enrichKey, initial]]);
    mutation.redis.get.mockImplementation(async (key: string) => store.get(key) ?? null);
    let raced = false;
    mutation.redis.eval.mockImplementation(async (...args: unknown[]) => {
      if (!raced) {
        raced = true;
        store.set(
          enrichKey,
          JSON.stringify({ plan_id: ENRICH_JOB_ID, status: 'running', steps: [stepOf('wait', 'complete')] }),
        );
      }
      const [, numkeys, key, expected, next] = args;
      if (numkeys !== 1 || typeof key !== 'string' || typeof next !== 'string' || store.get(key) !== expected) {
        return 0;
      }
      store.set(key, next);
      return 1;
    });

    await mutation.service.cancelEnrichment(ZONE_ID, ENRICH_JOB_ID);

    const stored = JSON.parse(store.get(enrichKey) ?? '{}');
    expect(stored.status).toBe('cancelled');
    expect(stored.steps).toEqual([stepOf('wait', 'complete')]);
  });

  it('records the cancelled attempt on top of a step write that landed in between', async () => {
    const mutation = makeMutationService({ serverLifecycle: ServerLifecycleStatus.FAILED });
    const { store, state } = planStore(mutation, planWith('failed', [stepOf('power_on', 'failed')]));
    state.beforeEval.push(() => store.set(KEY, planWith('failed', [stepOf('power_on', 'failed'), stepOf('late', 'complete')])));

    await mutation.service.retryCommissioning(ZONE_ID, DEVICE_ID, {
      bmcMac: 'AA:BB:CC:DD:EE:01',
      bmcUsername: 'admin',
      bmcPassword: 'secret',
    } as never);

    const stored = JSON.parse(store.get(KEY) ?? '{}');
    expect(stored.steps.map((step: { step_name: string }) => step.step_name)).toEqual([
      'power_on',
      'late',
      'cancelled_attempt',
    ]);
  });

  it('gives up with a warning after a bounded number of refused writes and never writes unconditionally', async () => {
    const mutation = makeMutationService();
    const { store, state } = planStore(mutation, planWith('running', [stepOf('power_on', 'running')]));
    for (let i = 0; i < 10; i++) {
      state.beforeEval.push(() => store.set(KEY, planWith('running', [stepOf('power_on', `running-${i}`)])));
    }

    await mutation.service.cancelCommissioning(ZONE_ID, DEVICE_ID);

    expect(state.evalCalls).toBe(5);
    expect(mutation.redis.set).not.toHaveBeenCalled();
    expect(JSON.parse(store.get(KEY) ?? '{}').status).toBe('running');
    expect(mutation.logger.warn).toHaveBeenCalledWith(expect.stringContaining('Gave up writing saga plan'));
  });
});
