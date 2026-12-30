import { isIPv4 } from 'node:net';

import { PLUGIN_EVENT_BUS, type PluginEventBus } from '@hydrahost/plugin-sdk';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type {
  CommissioningDeviceInput,
  CommissioningEnrichRequest,
  CommissioningEnrichStatusResponse,
  CommissioningProgressItem,
  CommissioningScanPollResponse,
  SagaStep,
  ScannedDevice,
  StepReason,
} from '@repo/api-client';
import { DEVICE_NAME_PREFIXES, StepReasonSchema } from '@repo/api-client';
import {
  Device,
  DeviceRole,
  DeviceSecretActorType,
  DeviceSecretKind,
  DeviceSecretPurpose,
  DeviceStatus,
  InterfaceType,
  JobStatus,
  JobType,
  LifecycleJobPhase,
  Prisma,
  ServerLifecycleStatus,
} from '@repo/database';
import { formatMacAddress } from '@repo/database/extensions/mac-address';
import { assignInternalName, postgresError } from '@repo/device-domain';
import { DeviceTelemetrySync, LifecycleJobRecord, type LifecycleFailureReason } from '@repo/lifecycle';
import { ENRICH_HUB_GRACE_MS, isRecord } from '@repo/utils';
import type { JobType as BullJobType, Job } from 'bullmq';
import { randomUUID } from 'crypto';
import type Redis from 'ioredis';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { ensureIpAddress } from 'src/common/ipam/ensure-ip-address';
import { softDeleteDeviceNetworkAndSecrets } from 'src/common/ipam/soft-delete-device-network';
import { REDIS_CLIENT, scanKeys } from 'src/common/redis';
import { REDIS_KEYS } from 'src/common/redis/redis-keys';
import { DeviceSecretService, SecretStorageUnavailableError } from 'src/device-secret/device-secret.service';
import { DeviceLifecycleEvent } from 'src/devices/device-lifecycle.events';
import { LifecycleInboundService } from 'src/lifecycle/inbound/lifecycle-inbound.service';
import { emitCommissionOutcome } from 'src/lifecycle/lifecycle-outcome-events';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { buildCommissionJobPayload, serverBootOptionsPatch } from 'src/utils/commission-job-payload';
import { OPEN_COMMISSION_JOB_STATUSES, resetCommissionJob, settleCommissionJob } from 'src/utils/settle-commission-job';
import { NETWORK_SCAN_RESULT_TTL_SECONDS } from 'src/zctrl/constants/lifecycle.constants';
import { DeviceContextService, bmcSecretDispatchFields, extractBmcIp } from 'src/zctrl/device-context.service';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { requireLiveLayerId } from 'src/zctrl/device-record/live-os.reader';
import { DhcpConfigPublisherService } from 'src/zctrl/dhcp/dhcp-config-publisher.service';
import { ZctrlCommissioningService } from 'src/zctrl/lifecycle/commissioning.service';
import { ZctrlEnrichmentService } from 'src/zctrl/lifecycle/enrichment.service';
import { ZctrlNetworkScanService, type NetworkScanPollResult } from 'src/zctrl/lifecycle/network-scan.service';
import { ZctrlPowerControlService } from 'src/zctrl/lifecycle/power-control.service';
import { ZctrlQueueService } from 'src/zctrl/queue/zctrl-queue.service';
import { z } from 'zod';
import {
  requireCommissioningZone,
  requireOperatorCommissioningZone,
  type CommissioningZone,
} from './commissioning-gate';
import { DiscoveryPendingReader } from './discovery-pending.reader';
import {
  isScanSettled,
  scanStepOutputSchema,
  subnetResultFromOutput,
  subnetStateFromPoll,
  withSubnetCounts,
  type ScanResultsMap,
  type ScanSubnetResult,
} from './scan-session';
import { requireZoneEnrichmentJob } from './zone-enrichment-job';

const ENRICHMENT_CANCELLED_REASON = 'Cancelled by operator';

const liveManagementPrefix = (zoneId: string) => Prisma.sql`
  p."zoneId" = ${zoneId} AND p."deletedAt" IS NULL AND p.role = 'MANAGEMENT'::"IpamRole"`;

const scanSessionSchema = z.object({
  zoneId: z.string(),
  planIds: z.array(z.string()),
  subnets: z.array(z.string()),
  startedAtMs: z.number().int().optional(),
});

// passthrough so a plan the hub writes back keeps the step fields it does not read (result, attempt, job_id)
const rawPlanStepSchema = z
  .object({
    step_name: z.string(),
    operation: z.string().optional().default(''),
    status: z.string(),
    started_at: z.number().nullable().optional(),
    completed_at: z.number().nullable().optional(),
    error: z.string().nullable().optional(),
    deadline_at_ms: z.number().nullable().optional(),
    result: z.unknown().optional(),
  })
  .passthrough();
type RawPlanStep = z.infer<typeof rawPlanStepSchema>;

// the wait steps publish their deadline in the running step result; accepted on the step itself too
const stepDeadlineSchema = z.object({ deadline_at_ms: z.number().int() });
function stepDeadlineAtMs(step: RawPlanStep): number | null {
  if (typeof step.deadline_at_ms === 'number') return step.deadline_at_ms;
  const fromResult = stepDeadlineSchema.safeParse(step.result);
  return fromResult.success ? fromResult.data.deadline_at_ms : null;
}

// a decided wait leaves { code, stage, detail } in its result; the web reads it before it parses the error text
const stepReasonSchema = z.object({ reason: StepReasonSchema });
function stepReason(step: RawPlanStep): StepReason | null {
  const fromResult = stepReasonSchema.safeParse(step.result);
  return fromResult.success ? fromResult.data.reason : null;
}

// the hub appends this step to a plan it abandons on a full retry, so the count of retries survives on the plan
const CANCELLED_ATTEMPT_STEP = 'cancelled_attempt';

// 'pxe' clears the override so the zone controller falls back to its default network boot
function ipmiBootDeviceOverride(bootDevice: CommissioningDeviceInput['bootDevice']): 'cdrom' | null {
  return bootDevice === 'cdrom' ? 'cdrom' : null;
}

const rawPlanSchema = z
  .object({
    plan_id: z.string().optional(),
    device_id: z.string().optional(),
    job_class: z.string().optional(),
    metadata: z.record(z.unknown()).optional(),
    created_at: z.number().optional(),
    status: z.string().optional(),
    steps: z.array(rawPlanStepSchema).optional(),
  })
  .passthrough();
type RawPlan = z.infer<typeof rawPlanSchema>;

const PLAN_WRITE_ATTEMPTS = 5;

// a plan that completed or was cancelled is left as it is. A failed plan takes the cancel too, whatever its steps:
// the zone controller may rewind it, and the rewind refuses a cancelled plan.
function markPlanCancelled(plan: RawPlan): boolean {
  const status = String(plan.status);
  if (status === 'complete' || status === 'cancelled') return false;
  plan.status = 'cancelled';
  plan.completed_at = Date.now() / 1000;
  return true;
}

type SagaProgressMap = Map<string, { steps: SagaStep[]; cancelledAttempts: number }>;

// Structural view of the BullMQ methods the queue sweep uses — lets one helper drive both the
// hub's LifecycleJobData queue and the (differently typed) collection queue.
interface SweepableQueue {
  getJobs: (types: BullJobType[]) => Promise<Array<Pick<Job, 'id' | 'data' | 'getState' | 'discard' | 'remove'>>>;
}

function scanSessionKey(sessionId: string): string {
  return `commissioning:scan-session:${sessionId}`;
}

// Raw-SQL index: under adapter-pg its name surfaces only in meta.driverAdapterError, never meta.target.
const ACTIVE_DEVICE_NAME_UNIQUE_INDEX = 'Device_active_onboarding_name_unique';
const PG_UNIQUE_VIOLATION = '23505';

class DuplicateBmcMacError extends Error {}

export function isDuplicateCommissionError(error: unknown): boolean {
  if (error instanceof DuplicateBmcMacError) return true;
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    const target = error.meta?.target;
    if (Array.isArray(target)) return target.includes('zoneId') && target.includes('name');
    if (String(target ?? '').includes(ACTIVE_DEVICE_NAME_UNIQUE_INDEX)) return true;
    return postgresError(error.meta)?.message.includes(ACTIVE_DEVICE_NAME_UNIQUE_INDEX) ?? false;
  }
  if (error instanceof Error) {
    const cause = error.cause;
    const code = isRecord(cause) && typeof cause.code === 'string' ? cause.code : null;
    const causeMessage = isRecord(cause) && typeof cause.message === 'string' ? cause.message : '';
    if (code === PG_UNIQUE_VIOLATION) {
      return (
        error.message.includes(ACTIVE_DEVICE_NAME_UNIQUE_INDEX) ||
        causeMessage.includes(ACTIVE_DEVICE_NAME_UNIQUE_INDEX)
      );
    }
  }
  return false;
}

function commissioningStatusFromLifecycle(
  match: { lifecycleStatus: ServerLifecycleStatus | null } | undefined,
): ScannedDevice['commissioningStatus'] {
  if (!match) return 'Detected';
  const lc = match.lifecycleStatus;
  if (lc === ServerLifecycleStatus.FAILED) return 'Failed';
  if (lc === ServerLifecycleStatus.INVENTORY) return 'Done';
  return 'InProgress';
}

// discovery can attach both a v4 and a v6 address to one interface; the zone controller targets v4
function preferIpv4(addresses: ReadonlyArray<{ address: string }> | undefined): string | null {
  const hosts = (addresses ?? []).map((a) => a.address.split('/')[0]).filter((h) => h.length > 0);
  return hosts.find((h) => isIPv4(h)) ?? hosts[0] ?? null;
}

@Injectable()
export class CommissioningService {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly zctrlNetworkScanService: ZctrlNetworkScanService,
    private readonly zctrlEnrichmentService: ZctrlEnrichmentService,
    private readonly zctrlCommissioningService: ZctrlCommissioningService,
    private readonly zctrlPowerControlService: ZctrlPowerControlService,
    private readonly zctrlQueueService: ZctrlQueueService,
    private readonly deviceContextService: DeviceContextService,
    protected readonly prisma: PrismaClient,
    private readonly contextService: ContextService,
    private readonly eventEmitter: EventEmitter2,
    private readonly deviceSecretService: DeviceSecretService,
    private readonly deviceRecordPublisher: DeviceRecordPublisher,
    private readonly dhcpPublisher: DhcpConfigPublisherService,
    @Logger(CommissioningService.name) private readonly logger: LoggerService,
    private readonly pendingReader: DiscoveryPendingReader,
    private readonly deviceTelemetrySync: DeviceTelemetrySync,
    @Inject(LifecycleInboundService)
    private readonly lifecycleInbound: Pick<LifecycleInboundService, 'recordPlanCancelled'>,
    @Optional()
    @Inject(PLUGIN_EVENT_BUS)
    private readonly eventBus: PluginEventBus | null = null,
  ) {}

  protected async requireZone(zoneId: string): Promise<CommissioningZone> {
    return requireCommissioningZone(this.contextService, this.prisma, zoneId);
  }

  private async requireCommissioningDevice(
    zoneId: string,
    deviceId: string,
  ): Promise<{ id: string; zoneId: string | null }> {
    const { organizationId } = await this.requireZone(zoneId);
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId, supplierId: organizationId, zoneId, role: null, deletedAt: null },
      select: { id: true, zoneId: true },
    });
    if (!device) throw new NotFoundException(`Commissioning device ${deviceId} not found`);
    return device;
  }

  private planMatchesDevice(plan: RawPlan, deviceId: string | null): boolean {
    if (!deviceId) return false;
    return plan.plan_id === deviceId || plan.device_id === deviceId;
  }

  private async getManagementSubnets(zoneId: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ prefix: string }>>(Prisma.sql`
      SELECT
        p.prefix::text AS prefix
      FROM
        "Prefix" p
      WHERE ${liveManagementPrefix(zoneId)}
      ORDER BY p.prefix
    `);
    return rows.map((r) => r.prefix);
  }

  private async normalizeZoneScanSubnets(zoneId: string, subnets: string[]): Promise<string[]> {
    const normalized: string[] = [];
    for (const subnet of subnets) {
      const rows = await this.prisma.$queryRaw<Array<{ normalized: string; contained: boolean }>>(Prisma.sql`
        SELECT
          network(${subnet}::inet)::text AS normalized,
          EXISTS (
            SELECT 1
            FROM "Prefix" p
            WHERE ${liveManagementPrefix(zoneId)} AND network(${subnet}::inet) <<= p.prefix
          ) AS contained
      `);
      const row = rows[0];
      if (!row?.normalized) {
        throw new BadRequestException(`Invalid subnet: ${subnet}`);
      }
      if (!row.contained) {
        throw new BadRequestException(`Subnet ${row.normalized} is not within a MANAGEMENT prefix of this zone`);
      }
      normalized.push(row.normalized);
    }
    return normalized;
  }

  async listManagementSubnets(zoneId: string): Promise<{ subnets: string[] }> {
    await this.requireZone(zoneId);
    const subnets = await this.getManagementSubnets(zoneId);
    return { subnets };
  }

  async scanZoneManagementSubnets(
    zoneId: string,
    subnetsOverride?: string[],
  ): Promise<{ sessionId: string; subnets: string[] }> {
    await this.requireZone(zoneId);

    const subnets = subnetsOverride?.length
      ? await this.normalizeZoneScanSubnets(zoneId, subnetsOverride)
      : await this.getManagementSubnets(zoneId);
    if (subnets.length === 0) {
      throw new BadRequestException('Zone has no MANAGEMENT subnets to scan');
    }

    const planIds: string[] = [];
    for (const subnet of subnets) {
      const { planId } = await this.zctrlNetworkScanService.startScan(zoneId, subnet);
      planIds.push(planId);
    }

    const sessionId = `scan-session-${randomUUID()}`;
    await this.redis.set(
      scanSessionKey(sessionId),
      JSON.stringify({ zoneId, planIds, subnets, startedAtMs: Date.now() }),
      'EX',
      NETWORK_SCAN_RESULT_TTL_SECONDS,
    );

    return { sessionId, subnets };
  }

  async pollScanSession(zoneId: string, sessionId: string): Promise<CommissioningScanPollResponse> {
    const zone = await this.requireZone(zoneId);

    const raw = await this.redis.get(scanSessionKey(sessionId));
    if (!raw) throw new NotFoundException('Scan session not found or expired');
    const session = scanSessionSchema.parse(JSON.parse(raw));
    if (session.zoneId !== zoneId) throw new NotFoundException('Scan session not found or expired');

    // the session names each plan's subnet by position, the only name a plan that failed outright has
    const scans = await Promise.all(
      session.planIds.map(async (planId, i) => {
        const subnet = session.subnets[i] ?? planId;
        const poll = await this.zctrlNetworkScanService.getScanResult(planId);
        const result = this.subnetResultFromPoll(sessionId, subnet, poll);
        return { subnet, result, state: subnetStateFromPoll(subnet, poll, result) };
      }),
    );
    const states = scans.map(({ state }) => state);
    const settled = states.filter(isScanSettled);

    if (settled.length < states.length) {
      return {
        status: 'pending',
        progress: {
          startedAtMs: session.startedAtMs ?? null,
          subnetsTotal: states.length,
          subnetsSettled: settled.length,
          subnets: states,
        },
      };
    }

    // a session whose every subnet failed still completes, so each failure keeps its reason and text
    const merged: ScanResultsMap = {};
    for (const { subnet, result } of scans) {
      if (result !== null) merged[subnet] = result;
    }

    const { devices, knownIps } = await this.findNewDevicesFromScanResults(merged, zoneId, zone.organizationId);
    const newIps = new Set(devices.map((device) => device.bmcIp));
    const subnets = scans.map(({ state, result }) => withSubnetCounts(state, result, knownIps, newIps));
    const failedSubnets = subnets.flatMap(({ subnet, error }) =>
      error === null ? [] : [{ subnet, error: error.message }],
    );
    const hostsTotal = new Set(
      Object.values(merged)
        .filter((result) => !result.errored)
        .flatMap((result) => Object.keys(result.results)),
    ).size;

    return {
      status: 'complete',
      result: {
        devices,
        total: devices.length,
        hostsTotal,
        knownDevices: knownIps.size,
        partial: failedSubnets.length > 0,
        subnetsTotal: scans.length,
        subnetsFailed: failedSubnets.length,
        failedSubnets,
        subnets,
      },
    };
  }

  private subnetResultFromPoll(
    sessionId: string,
    subnet: string,
    poll: NetworkScanPollResult,
  ): ScanSubnetResult | null {
    if (poll.status !== 'complete' || !poll.result) return null;
    const parsed = scanStepOutputSchema.safeParse(poll.result.scanResults);
    if (!parsed.success) {
      this.logger.warn(`Scan session ${sessionId} returned malformed results for ${subnet}: ${parsed.error.message}`);
      return null;
    }
    return subnetResultFromOutput(subnet, parsed.data);
  }

  private async findNewDevicesFromScanResults(
    scanResults: ScanResultsMap,
    zoneId: string,
    organizationId: string,
  ): Promise<{ devices: ScannedDevice[]; knownIps: Set<string> }> {
    const allIps: string[] = [];
    const ipToScanDataMap = new Map<string, { mac: string; hasIpmi: boolean; hasRedfish: boolean }>();

    for (const subnetResult of Object.values(scanResults)) {
      if (subnetResult.errored) continue;
      for (const [ip, deviceInfo] of Object.entries(subnetResult.results)) {
        const mac = deviceInfo.mac && deviceInfo.mac !== 'N/A' ? deviceInfo.mac.toUpperCase() : '';
        allIps.push(ip);
        ipToScanDataMap.set(ip, { mac, hasIpmi: deviceInfo.ipmi, hasRedfish: deviceInfo.redfish });
      }
    }
    if (allIps.length === 0) return { devices: [], knownIps: new Set() };

    const uniqueIps = [...new Set(allIps)];

    const knownMacs = [...new Set(uniqueIps.map((ip) => ipToScanDataMap.get(ip)!.mac).filter(Boolean))];
    const ipsWithoutMac = uniqueIps.filter((ip) => !ipToScanDataMap.get(ip)!.mac);

    const inProgressByMac = new Map<string, { lifecycleStatus: ServerLifecycleStatus | null }>();
    const completedMacs = new Set<string>();
    const inProgressByIp = new Map<string, { lifecycleStatus: ServerLifecycleStatus | null }>();
    const completedIps = new Set<string>();

    if (knownMacs.length > 0) {
      const interfaces = await this.prisma.interface.findMany({
        where: {
          OR: knownMacs.map((mac) => ({ macAddress: { equals: mac, mode: 'insensitive' as const } })),
          deletedAt: null,
          // Management IPs/MACs aren't globally unique — another tenant's device at the same address must not exclude or leak status here.
          device: { deletedAt: null, supplierId: organizationId, zoneId },
        },
        select: { macAddress: true, device: { select: { role: true, server: { select: { lifecycleStatus: true } } } } },
      });
      for (const iface of interfaces) {
        if (!iface.macAddress) continue;
        const mac = iface.macAddress.toUpperCase();
        if (iface.device.role === null) {
          inProgressByMac.set(mac, { lifecycleStatus: iface.device.server?.lifecycleStatus ?? null });
        } else {
          completedMacs.add(mac);
        }
      }
    }

    if (ipsWithoutMac.length > 0) {
      const rows = await this.prisma.$queryRaw<
        Array<{ address: string; deviceRole: string | null; lifecycleStatus: ServerLifecycleStatus | null }>
      >(Prisma.sql`
        SELECT
          host(ip.address) AS address,
          d."role" AS "deviceRole",
          s."lifecycleStatus"
        FROM
          "IpAddress" ip
        JOIN "Interface" i ON
          i.id = ip."interfaceId"
          AND i."mgmtOnly"
          AND i."deletedAt" IS NULL
        JOIN "Device" d ON
          d.id = i."deviceId"
          AND d."deletedAt" IS NULL
          AND d."supplierId" = ${organizationId}
          AND d."zoneId" = ${zoneId}
        LEFT JOIN "Server" s ON
          s."deviceId" = d.id
        WHERE
          ip."deletedAt" IS NULL
          AND host(ip.address) IN (${Prisma.join(ipsWithoutMac)})
      `);
      for (const r of rows) {
        if (r.deviceRole === null) inProgressByIp.set(r.address, { lifecycleStatus: r.lifecycleStatus });
        else completedIps.add(r.address);
      }
    }

    const knownIps = new Set<string>();
    const newIps: string[] = [];
    for (const ip of uniqueIps) {
      const { mac } = ipToScanDataMap.get(ip)!;
      if (mac ? completedMacs.has(mac) : completedIps.has(ip)) knownIps.add(ip);
      else newIps.push(ip);
    }

    const newDevices: ScannedDevice[] = newIps.map((ip) => {
      const scanData = ipToScanDataMap.get(ip)!;
      const match = scanData.mac ? inProgressByMac.get(scanData.mac) : inProgressByIp.get(ip);
      return {
        id: null,
        bmcMac: scanData.mac,
        bmcIp: ip,
        nicMac: '',
        nicIp: '',
        hasIpmi: scanData.hasIpmi,
        hasRedfish: scanData.hasRedfish,
        serial: '',
        boardSerial: '',
        chassisSerial: '',
        manufacturer: '',
        enriched: false,
        enrichmentRead: 'unavailable',
        commissioningStatus: commissioningStatusFromLifecycle(match),
      };
    });

    await this.pendingReader.enrich(newDevices, zoneId);
    return { devices: newDevices, knownIps };
  }

  async enrichDevice(zoneId: string, request: CommissioningEnrichRequest): Promise<{ success: true; planId: string }> {
    await this.requireZone(zoneId);
    try {
      // Seal creds ephemerally (no DB row) — enrich_via_pxe never carries plaintext creds.
      return await this.zctrlEnrichmentService.startEnrichment(
        zoneId,
        request.bmcIp,
        (planId) =>
          this.deviceSecretService.sealEphemeral(
            zoneId,
            planId,
            DeviceSecretPurpose.BMC,
            DeviceSecretKind.USER,
            { user: request.bmcUsername, pass: request.bmcPassword },
            { type: DeviceSecretActorType.USER, id: this.contextService.userId },
          ),
        request.liveOs,
      );
    } catch (error) {
      if (error instanceof SecretStorageUnavailableError) {
        this.logger.warn(`[Commissioning] Enrichment unavailable for zone ${zoneId}: ${error.message}`);
        throw new ServiceUnavailableException(
          `Cannot enrich: BMC credentials can't be sealed for this zone yet (${error.message}). ` +
            `The zone must be enrolled in zone-crypto before enrichment.`,
        );
      }
      this.logger.error(`Enrichment enqueue failed: ${getErrorMessage(error)}`);
      throw error;
    }
  }

  async pollEnrichmentStatus(zoneId: string, planId: string): Promise<CommissioningEnrichStatusResponse> {
    await this.requireZone(zoneId);
    const job = await this.requireEnrichmentJob(zoneId, planId);

    const raw = await this.redis.get(REDIS_KEYS.sagaPlanById(zoneId, planId));
    if (!raw) return this.enrichStatusFromJob(job);

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (error) {
      this.logger.warn(`[Commissioning] Non-JSON enrich plan ${planId}: ${getErrorMessage(error)}`);
      return { status: 'unknown', error: null };
    }
    const parsed = rawPlanSchema.safeParse(json);
    if (!parsed.success) {
      this.logger.warn(`[Commissioning] Malformed enrich plan ${planId}: ${parsed.error.message}`);
      return { status: 'unknown', error: null };
    }
    const plan = parsed.data;

    const failedStep = (plan.steps ?? []).find((s) => s.status === 'failed');
    if (failedStep || plan.status === 'failed') {
      const error = failedStep?.error ?? `Enrichment saga ${planId} failed`;
      return { status: 'failed', error };
    }
    if (plan.status === 'cancelled') return { status: 'expired', error: null };
    if (plan.status === 'complete') return { status: 'complete', error: null };
    return { status: this.enrichPendingOrExpired(job), error: null };
  }

  // with no zone controller plan to read, the lifecycle row is the authority: a settled job reports its outcome, an open one waits
  private enrichStatusFromJob(job: LifecycleJobRecord): CommissioningEnrichStatusResponse {
    switch (job.data.phase) {
      case LifecycleJobPhase.COMPLETED:
        return { status: 'complete', error: null };
      case LifecycleJobPhase.FAILED:
      case LifecycleJobPhase.ABORTED:
        return { status: 'failed', error: job.data.error ?? `Enrichment job ${job.data.id} failed` };
      default:
        return { status: this.enrichPendingOrExpired(job), error: null };
    }
  }

  // Inside the shared hub grace the device is still booting (pending); past it the TTL'd zone controller plan is gone for good.
  private enrichPendingOrExpired(job: LifecycleJobRecord): 'pending' | 'expired' {
    return Date.now() - job.data.createdAt.getTime() >= ENRICH_HUB_GRACE_MS ? 'expired' : 'pending';
  }

  private requireEnrichmentJob(zoneId: string, planId: string): Promise<LifecycleJobRecord> {
    return requireZoneEnrichmentJob(zoneId, planId);
  }

  async cancelEnrichment(zoneId: string, planId: string): Promise<{ success: boolean; message: string }> {
    await this.requireZone(zoneId);
    await this.requireEnrichmentJob(zoneId, planId);

    await this.cancelEnrichZctrlJobs(zoneId, planId);
    await this.cancelRedisEnrichPlan(zoneId, planId);
    // the zone controller ends a cancelled wait without a notification, so the job row settles here or never
    await this.lifecycleInbound.recordPlanCancelled(planId, ENRICHMENT_CANCELLED_REASON);

    this.logger.log(`[Commissioning] Cancelled enrichment plan=${planId} zone=${zoneId}`);
    return { success: true, message: 'Enrichment cancelled' };
  }

  private async cancelRedisEnrichPlan(zoneId: string, planId: string): Promise<void> {
    try {
      const key = REDIS_KEYS.sagaPlanById(zoneId, planId);
      const raw = await this.redis.get(key);
      if (!raw) return;
      const parsed = rawPlanSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return;
      await this.updateSagaPlanIfUnchanged(key, { raw, plan: parsed.data }, markPlanCancelled, () => true);
    } catch (error) {
      this.logger.warn(`[Commissioning] Failed to cancel enrich plan ${planId}: ${getErrorMessage(error)}`);
    }
  }

  async refreshEnrichment(zoneId: string, devices: ScannedDevice[]): Promise<ScannedDevice[]> {
    await this.requireZone(zoneId);
    await this.pendingReader.enrich(devices, zoneId);
    return devices;
  }

  async validateCommissioning(zoneId: string, devices: CommissioningDeviceInput[]) {
    await this.requireZone(zoneId);
    if (!devices || !Array.isArray(devices) || devices.length === 0) {
      throw new BadRequestException('No devices provided for commissioning');
    }

    const testPromises = devices.map(async (device) => {
      const baseReturn = {
        bmcIp: device.bmcIp || '',
      };

      if (!device.bmcUsername || !device.bmcPassword) {
        return {
          ...baseReturn,
          success: false,
          message: `IPMI credentials missing - Username: ${device.bmcUsername ? 'OK' : 'MISSING'}, Password: ${device.bmcPassword ? 'OK' : 'MISSING'}`,
        };
      }
      if (!device.bmcIp) {
        return {
          ...baseReturn,
          bmcIp: '',
          success: false,
          message: 'IPMI IP address is required for connectivity test',
        };
      }

      const jobId = randomUUID();
      try {
        // Seal creds ephemerally (no DB row) — power_status never sees plaintext.
        const bmcSecret = await this.deviceSecretService.sealEphemeral(
          zoneId,
          jobId,
          DeviceSecretPurpose.BMC,
          DeviceSecretKind.USER,
          { user: device.bmcUsername, pass: device.bmcPassword },
          { type: DeviceSecretActorType.USER, id: this.contextService.userId },
        );
        const bullmqJob = await this.zctrlPowerControlService.checkPowerStatus(zoneId, device.bmcIp, bmcSecret, jobId);
        const state = await this.zctrlPowerControlService.waitForJobCompletion(bullmqJob, zoneId);
        return {
          ...baseReturn,
          success: state === 'completed',
          message: state === 'completed' ? 'IPMI connectivity test passed' : 'IPMI validation failed',
        };
      } catch (error) {
        if (error instanceof SecretStorageUnavailableError) {
          return {
            ...baseReturn,
            success: false,
            message: `Cannot validate: BMC credentials can't be sealed for this zone yet (${error.message}). The zone must be enrolled in zone-crypto.`,
          };
        }
        return { ...baseReturn, success: false, message: `IPMI connectivity test failed: ${getErrorMessage(error)}` };
      }
    });

    const settled = await Promise.allSettled(testPromises);
    const ipmiTestResults = settled.map((result, index) => {
      if (result.status === 'fulfilled') return result.value;
      const device = devices[index];
      return {
        bmcIp: device.bmcIp || '',
        success: false,
        message: `IPMI connectivity test failed: ${getErrorMessage(result.reason)}`,
      };
    });

    const successfulTests = ipmiTestResults.filter((r) => r.success).length;
    const failedTests = ipmiTestResults.filter((r) => !r.success).length;

    return {
      success: true,
      message: `Device validation completed. IPMI: ${successfulTests}/${devices.length} passed.`,
      ipmiTestResults,
      totalDevices: devices.length,
      successfulTests,
      failedTests,
    };
  }

  async commissionDevices(zoneId: string, devices: CommissioningDeviceInput[]) {
    const { organizationId } = await this.requireZone(zoneId);
    if (!devices || !Array.isArray(devices) || devices.length === 0) {
      throw new BadRequestException('No devices provided for commissioning');
    }

    const deviceIds: string[] = [];
    const failedDevices: Array<{ bmcMac: string; error: string }> = [];

    for (const device of devices) {
      try {
        const liveLayerId = device.liveOs ? await requireLiveLayerId(this.prisma, device.liveOs) : null;
        const enrichment = device.nicMac
          ? { nicMac: device.nicMac, nicIp: device.nicIp, serial: device.serial }
          : undefined;

        const deviceRecord = await this.prisma.$transaction(
          async (tx) => {
            const deviceRecord = await this.createCommissioningDevice(
              tx,
              {
                zoneId,
                organizationId,
                bmcMac: device.bmcMac,
                bmcIp: device.bmcIp,
                osIp: device.osIp,
                ipmiBootDeviceOverride: ipmiBootDeviceOverride(device.bootDevice),
              },
              enrichment,
            );

            await assignInternalName(tx, deviceRecord.id, device.internalNamePrefix);

            await this.saveBmcCredentials(
              { deviceId: deviceRecord.id, bmcUser: device.bmcUsername, bmcPass: device.bmcPassword },
              tx,
            );

            return deviceRecord;
          },
          { timeout: 15_000 },
        );
        this.deviceTelemetrySync.markDirty([deviceRecord.id]);
        this.logger.log(
          `[Commissioning] Created commissioning device ${deviceRecord.id} (role=null) for ${device.bmcMac}`,
        );

        try {
          await this.prisma.job.create({
            data: {
              id: deviceRecord.id,
              jobType: JobType.Commission,
              status: JobStatus.Pending,
              device: { connect: { id: deviceRecord.id } },
              job: buildCommissionJobPayload({
                zoneId,
                bmcMac: device.bmcMac,
                bmcIp: device.bmcIp ?? null,
                liveLayerId,
                ipxeBuildTarget: device.ipxeBuildTarget ?? null,
                purgeTtys: device.purgeTtys ?? null,
              }),
            },
          });
          // the reservation reads the target from this job, which did not exist when the device's IPs were published
          if (device.ipxeBuildTarget) {
            await this.dhcpPublisher.republishForDevice(deviceRecord.id);
          }
          try {
            const published = await this.deviceRecordPublisher.writeForDevice(deviceRecord.id, {
              supersedePlaceholders: true,
            });
            DeviceRecordPublisher.warnIfPublishSkipped(this.logger, published, 'commission', deviceRecord.id);
          } catch (publishErr) {
            this.logger.warn(
              `[Commissioning] device_record publish failed for ${deviceRecord.id} (non-fatal; render-on-miss backstop): ${getErrorMessage(publishErr)}`,
            );
          }
          const deviceContext = device.bmcIp ? { bmcIp: device.bmcIp } : undefined;
          await this.zctrlCommissioningService.commissionDevice(
            deviceRecord.id,
            deviceRecord.id,
            {},
            zoneId,
            deviceContext,
          );
          this.logger.log(`[Commissioning] Commission saga enqueued for device ${deviceRecord.id}`);
        } catch (postErr) {
          await this.softDeleteCommissioningDevice(zoneId, deviceRecord.id, {
            error: getErrorMessage(postErr),
            reason: 'dispatch_failed',
          }).catch((cleanupErr) =>
            this.logger.error(
              `[Commissioning] CRITICAL: enqueue failed AND teardown failed for device ${deviceRecord.id} — ` +
                `orphaned role=null device with sealed creds, needs manual cleanup: ${getErrorMessage(cleanupErr)}`,
            ),
          );
          throw postErr;
        }

        deviceIds.push(deviceRecord.id);
      } catch (error) {
        const errorMsg = isDuplicateCommissionError(error)
          ? `BMC ${device.bmcMac} already exists in this data center`
          : getErrorMessage(error);
        this.logger.error(`[Commissioning] Failed for ${device.bmcMac}: ${errorMsg}`);
        failedDevices.push({ bmcMac: device.bmcMac, error: errorMsg });
      }
    }

    const allFailed = deviceIds.length === 0 && devices.length > 0;
    return {
      success: !allFailed,
      message: allFailed
        ? 'Failed to commission any devices'
        : `Commissioning started for ${deviceIds.length}/${devices.length} devices.`,
      processedDevices: devices.length,
      createdCount: deviceIds.length,
      failedCount: failedDevices.length,
      deviceIds,
      failedDevices: failedDevices.length > 0 ? failedDevices : undefined,
    };
  }

  private async createCommissioningDevice(
    tx: Prisma.TransactionClient,
    input: {
      zoneId: string;
      organizationId: string;
      bmcMac: string;
      bmcIp: string | null;
      osIp: string | null;
      ipmiBootDeviceOverride: string | null;
    },
    enrichment?: { nicMac?: string; nicIp?: string; serial?: string },
  ): Promise<Device> {
    const bmcIp = input.bmcIp && input.bmcIp.trim() !== '' ? input.bmcIp.split('/')[0] : null;
    const bmcMac = input.bmcMac.trim() !== '' ? input.bmcMac : null;
    const macDigits = bmcMac === null ? '' : bmcMac.replace(/[^a-f0-9]/gi, '').toLowerCase();
    const name = macDigits !== '' ? macDigits : bmcIp === null ? null : `bmc-${bmcIp.replace(/\./g, '-')}`;
    if (name === null) throw new BadRequestException('A commissioning row needs a BMC MAC or a BMC address');

    // A commissioned device can carry a name other than its MAC digits, so the name index alone
    // misses it and the BMC IP it already holds would surface as the refusal instead.
    if (bmcMac !== null) {
      const existing = await tx.interface.findFirst({
        where: {
          type: InterfaceType.IPMI_BMC,
          deletedAt: null,
          macAddress: { equals: formatMacAddress(bmcMac), mode: 'insensitive' },
          device: { zoneId: input.zoneId, deletedAt: null },
        },
        select: { id: true },
      });
      if (existing) throw new DuplicateBmcMacError(`BMC ${bmcMac} already exists in this data center`);
    }

    const device = await tx.device.create({
      data: {
        name,
        role: null,
        status: DeviceStatus.PLANNED,
        zoneId: input.zoneId,
        supplierId: input.organizationId,
        systemSerial: enrichment?.serial || null,
        ipmiBootDeviceOverride: input.ipmiBootDeviceOverride,
      },
    });

    const ipmiInterface = await tx.interface.create({
      data: {
        deviceId: device.id,
        name: 'IPMI',
        macAddress: bmcMac,
        type: InterfaceType.IPMI_BMC,
        mgmtOnly: true,
        markConnected: true,
      },
    });
    if (bmcIp) {
      const outcome = await ensureIpAddress(tx, {
        address: await this.composeAddressWithPrefixMask(tx, bmcIp, input.zoneId),
        interfaceId: ipmiInterface.id,
        deviceId: device.id,
        organizationId: input.organizationId,
        zoneId: input.zoneId,
      });
      if (outcome === 'invalid' || outcome === 'assigned-elsewhere') {
        throw new BadRequestException(`BMC IP ${bmcIp} could not be assigned (${outcome})`);
      }
    }

    const eth0Ip = input.osIp || enrichment?.nicIp || null;
    if (enrichment?.nicMac || eth0Ip) {
      const nicMac = enrichment?.nicMac ?? null;
      // A shared-LAN BMC can answer with the host NIC's MAC; the per-device MAC index rejects a second row.
      const bmcSharesNicMac =
        nicMac !== null && bmcMac !== null && formatMacAddress(nicMac) === formatMacAddress(bmcMac);
      if (bmcSharesNicMac) {
        this.logger.warn(`[Commissioning] BMC ${bmcMac} shares the NIC MAC — creating eth0 without one`);
      }
      const nicInterface = await tx.interface.create({
        data: {
          deviceId: device.id,
          name: 'eth0',
          macAddress: bmcSharesNicMac ? null : nicMac,
          markConnected: true,
        },
      });
      if (eth0Ip) {
        const outcome = await ensureIpAddress(tx, {
          address: await this.composeAddressWithPrefixMask(tx, eth0Ip, input.zoneId),
          interfaceId: nicInterface.id,
          deviceId: device.id,
          organizationId: input.organizationId,
          zoneId: input.zoneId,
        });
        if (outcome === 'invalid' || outcome === 'assigned-elsewhere') {
          throw new BadRequestException(`Primary IP ${eth0Ip} could not be assigned (${outcome})`);
        }
      }
    }

    return device;
  }

  /** Saga dispatch fails closed without a sealed BMC secret, so a failed seal must throw and abort the device-creation transaction up front. */
  private async saveBmcCredentials(
    input: { deviceId: string; bmcUser: string; bmcPass: string },
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    if (!input.bmcUser || !input.bmcPass) return;
    await this.deviceSecretService.write(
      input.deviceId,
      DeviceSecretPurpose.BMC,
      DeviceSecretKind.USER,
      { user: input.bmcUser, pass: input.bmcPass },
      this.contextService.userId,
      { skipIfLivePresent: true, tx },
    );
    this.logger.log(`[Commissioning] Sealed BMC credentials for device ${input.deviceId}`);
  }

  async getCommissioningProgress(zoneId: string): Promise<{ success: boolean; data: CommissioningProgressItem[] }> {
    const { organizationId } = await this.requireZone(zoneId);

    try {
      const devices = await this.prisma.device.findMany({
        where: {
          supplierId: organizationId,
          zoneId,
          role: null,
          deletedAt: null,
          interfaces: { some: { type: InterfaceType.IPMI_BMC, deletedAt: null } },
        },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          status: true,
          zoneId: true,
          createdAt: true,
          updatedAt: true,
          systemSerial: true,
          server: { select: { lifecycleStatus: true } },
          jobs: {
            where: { jobType: JobType.Commission },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { status: true },
          },
          interfaces: {
            where: { deletedAt: null },
            select: {
              type: true,
              macAddress: true,
              mgmtOnly: true,
              ipAddresses: { where: { deletedAt: null }, select: { address: true } },
            },
          },
        },
      });

      const zoneStatuses = await this.prisma.zoneStatus.findMany({
        where: { zoneId },
        select: { isOnline: true },
      });
      const zoneOnline = zoneStatuses.some((z) => z.isOnline);

      const sagaStepsByDeviceId = await this.fetchSagaStepsForDevices(
        devices.map((d) => ({ id: d.id, zoneId: d.zoneId })),
      );

      const data: CommissioningProgressItem[] = devices.map((d) => {
        const ipmi =
          d.interfaces.find((i) => i.type === InterfaceType.IPMI_BMC) ?? d.interfaces.find((i) => i.mgmtOnly);
        const nics = d.interfaces.filter((i) => i !== ipmi && !i.mgmtOnly);
        const nic =
          nics.find((i) => i.macAddress && i.ipAddresses.length > 0) ?? nics.find((i) => i.macAddress) ?? nics[0];
        const progress = sagaStepsByDeviceId.get(d.id) ?? { steps: [], cancelledAttempts: 0 };
        const commissionJobStatus = d.jobs[0]?.status ?? null;
        const commissionJobActive =
          commissionJobStatus !== null && OPEN_COMMISSION_JOB_STATUSES.includes(commissionJobStatus);
        return {
          deviceId: d.id,
          bmcMac: ipmi?.macAddress ?? null,
          bmcIp: preferIpv4(ipmi?.ipAddresses),
          nicMac: nic?.macAddress ?? null,
          nicIp: preferIpv4(nic?.ipAddresses),
          serial: d.systemSerial ?? null,
          deviceStatus: d.status,
          zoneId: d.zoneId,
          zoneOnline,
          // a retry leaves the server FAILED while its saga runs, so the durable markers wait for the job to settle
          lifecycleFailed: d.server?.lifecycleStatus === ServerLifecycleStatus.FAILED && !commissionJobActive,
          lifecycleQualified: d.server?.lifecycleStatus === ServerLifecycleStatus.INVENTORY && !commissionJobActive,
          sagaSteps: progress.steps,
          cancelledAttempts: progress.cancelledAttempts,
          createdAt: d.createdAt.toISOString(),
          updatedAt: d.updatedAt.toISOString(),
        };
      });

      return { success: true, data };
    } catch (error) {
      this.logger.error(`Failed to fetch commissioning progress for zone ${zoneId}: ${getErrorMessage(error)}`);
      throw new BadRequestException(`Failed to fetch commissioning progress: ${getErrorMessage(error)}`);
    }
  }

  private async fetchSagaStepsForDevices(
    records: Array<{ id: string; zoneId: string | null }>,
  ): Promise<SagaProgressMap> {
    const stepsByDeviceId: SagaProgressMap = new Map();
    for (const record of records) stepsByDeviceId.set(record.id, { steps: [], cancelledAttempts: 0 });
    if (records.length === 0) return stepsByDeviceId;

    const recordsByZone = new Map<string, string[]>();
    for (const record of records) {
      if (!record.zoneId) continue;
      const group = recordsByZone.get(record.zoneId) ?? [];
      group.push(record.id);
      recordsByZone.set(record.zoneId, group);
    }

    await Promise.all(
      [...recordsByZone.entries()].map(async ([zoneUuid, deviceIds]) => {
        try {
          const zoneSteps = await this.fetchSagaStepsForZone(zoneUuid, deviceIds);
          for (const [deviceId, steps] of zoneSteps) stepsByDeviceId.set(deviceId, steps);
        } catch (error) {
          this.logger.warn(`Failed to fetch saga steps for zone ${zoneUuid}: ${getErrorMessage(error)}`);
        }
      }),
    );

    return stepsByDeviceId;
  }

  private async fetchSagaStepsForZone(zoneUuid: string, deviceIds: string[]): Promise<SagaProgressMap> {
    const latestPlanByPhaseByDevice = new Map<string, Map<string, { createdAt: number; steps: RawPlanStep[] }>>();
    for (const deviceId of deviceIds) latestPlanByPhaseByDevice.set(deviceId, new Map());

    const planKeys = await scanKeys(this.redis, REDIS_KEYS.sagaPlan(zoneUuid));
    if (planKeys.length === 0) return this.sagaStepsMapsFromPlanPhases(latestPlanByPhaseByDevice);

    const pipeline = this.redis.pipeline();
    for (const key of planKeys) pipeline.get(key);
    const results = await pipeline.exec();
    if (!results) return this.sagaStepsMapsFromPlanPhases(latestPlanByPhaseByDevice);

    for (const [err, data] of results) {
      if (err || typeof data !== 'string') continue;
      const parsed = rawPlanSchema.safeParse(JSON.parse(data));
      if (!parsed.success) continue;
      const plan = parsed.data;

      const phase = String(
        plan.job_class ?? (plan.metadata as Record<string, unknown> | undefined)?.saga_name ?? 'unknown',
      );
      const createdAt = Number(plan.created_at ?? 0);
      const planSteps = plan.steps ?? [];

      for (const deviceId of deviceIds) {
        if (!this.planMatchesDevice(plan, deviceId)) continue;
        const phaseMap = latestPlanByPhaseByDevice.get(deviceId)!;
        const existing = phaseMap.get(phase);
        if (!existing || createdAt > existing.createdAt) phaseMap.set(phase, { createdAt, steps: planSteps });
      }
    }

    return this.sagaStepsMapsFromPlanPhases(latestPlanByPhaseByDevice);
  }

  private sagaStepsMapsFromPlanPhases(
    latestPlanByPhaseByDevice: Map<string, Map<string, { createdAt: number; steps: RawPlanStep[] }>>,
  ): SagaProgressMap {
    const stepsByDeviceId: SagaProgressMap = new Map();
    for (const [deviceId, latestPlanByPhase] of latestPlanByPhaseByDevice) {
      const steps: SagaStep[] = [];
      // one retry stamps its marker with the same clock on every phase's plan, so a stamp is one attempt
      const cancelledAttempts = new Set<number | string>();
      for (const [phase, { steps: planSteps }] of latestPlanByPhase) {
        for (const step of planSteps) {
          if (step.step_name === CANCELLED_ATTEMPT_STEP) {
            cancelledAttempts.add(step.started_at ?? `${phase}:${cancelledAttempts.size}`);
            continue;
          }
          steps.push({
            name: step.step_name,
            operation: step.operation,
            status: step.status,
            phase,
            startedAt: step.started_at ? new Date(step.started_at * 1000).toISOString() : null,
            completedAt: step.completed_at ? new Date(step.completed_at * 1000).toISOString() : null,
            error: step.error ?? null,
            deadlineAtMs: stepDeadlineAtMs(step),
            reason: stepReason(step),
          });
        }
      }
      stepsByDeviceId.set(deviceId, { steps, cancelledAttempts: cancelledAttempts.size });
    }
    return stepsByDeviceId;
  }

  async acknowledgeCommissioning(zoneId: string, deviceId: string): Promise<{ success: boolean; message: string }> {
    await this.requireCommissioningDevice(zoneId, deviceId);

    await this.prisma.$transaction(async (tx) => {
      const server = await tx.server.findUnique({
        where: { deviceId },
        select: { lifecycleStatus: true },
      });
      if (server?.lifecycleStatus !== ServerLifecycleStatus.INVENTORY) {
        throw new ConflictException(
          `Device ${deviceId} is not qualified (lifecycle: ${server?.lifecycleStatus ?? 'none'}); cannot acknowledge`,
        );
      }

      const claimed = await tx.device.updateMany({
        where: { id: deviceId, role: null, deletedAt: null },
        data: { role: DeviceRole.Server, status: DeviceStatus.ACTIVE },
      });
      if (claimed.count === 0) {
        throw new ConflictException(`Device ${deviceId} was concurrently assigned a role`);
      }
      // names a device commissioned without a prefix; one that already has a name keeps it
      await assignInternalName(tx, deviceId, DEVICE_NAME_PREFIXES.Server[0]);
    });

    this.deviceTelemetrySync.markDirty([deviceId]);
    this.logger.log(`[Commissioning] Device ${deviceId} acknowledged — promoted to Server`);

    try {
      const published = await this.deviceRecordPublisher.writeForDevice(deviceId);
      DeviceRecordPublisher.warnIfPublishSkipped(this.logger, published, 'acknowledge', deviceId);
    } catch (publishErr) {
      this.logger.warn(
        `[Commissioning] device_record publish failed after acknowledge for ${deviceId} (non-fatal): ${getErrorMessage(publishErr)}`,
      );
    }

    return { success: true, message: `Device ${deviceId} promoted to Server` };
  }

  // The hub writes a plan only while it is still the string the hub read, so a step write that landed in between is kept.
  private static readonly SET_IF_UNCHANGED_LUA = `
    if redis.call('GET', KEYS[1]) == ARGV[1] then
      redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
      return 1
    end
    return 0
  `;

  private static readonly RESET_FAILED_STEP_LUA = `
    local raw = redis.call('GET', KEYS[1])
    if not raw then return nil end
    local plan = cjson.decode(raw)
    local steps = plan.steps or {}
    local found = false
    for i, s in ipairs(steps) do
      if s.status == 'failed' then
        s.status = 'pending'
        s.error = cjson.null
        s.started_at = cjson.null
        s.completed_at = cjson.null
        found = true
        break
      end
    end
    if not found then return 0 end
    plan.status = 'pending'
    plan.error = cjson.null
    plan.completed_at = cjson.null
    redis.call('SET', KEYS[1], cjson.encode(plan), 'KEEPTTL')
    return 1
  `;

  async retryCommissioningStep(zoneId: string, deviceId: string): Promise<{ success: boolean; message: string }> {
    await this.requireCommissioningDevice(zoneId, deviceId);

    const server = await this.prisma.server.findUnique({ where: { deviceId }, select: { lifecycleStatus: true } });
    if (server?.lifecycleStatus !== ServerLifecycleStatus.FAILED) {
      throw new ConflictException(
        `Device ${deviceId} is not in a failed state (lifecycle: ${server?.lifecycleStatus ?? 'none'}); nothing to retry`,
      );
    }

    const planId = await this.findFailedCommissionPlanId(zoneId, deviceId);
    if (!planId) {
      throw new NotFoundException(
        `No saga plan found for device ${deviceId} in zone ${zoneId} — the plan may have expired from Redis`,
      );
    }

    const key = REDIS_KEYS.sagaPlanById(zoneId, planId);
    const evalCmd = this.redis.eval.bind(this.redis);
    const result = await evalCmd(CommissioningService.RESET_FAILED_STEP_LUA, 1, key);
    if (result === null) {
      throw new NotFoundException(`Saga plan ${planId} no longer exists in Redis`);
    }
    if (result === 0) {
      throw new ConflictException(`No failed step found in plan ${planId} — nothing to reset`);
    }

    await resetCommissionJob(this.prisma, planId);

    const payload = await this.buildCommissionRetryPayload(deviceId);

    await this.zctrlQueueService.enqueueSagaJob(zoneId, 'commission', planId, payload, deviceId);

    await this.prisma.server.update({
      where: { deviceId },
      data: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING },
    });

    this.logger.log(
      `[Commissioning] Retry-step: reset failed step in plan ${planId} and re-enqueued commission for device ${deviceId}`,
    );
    return { success: true, message: `Retrying from the failed step for device ${deviceId}` };
  }

  // Only the commission plan: a system saga such as inventory_collection can carry the same failed step, but the
  // the zone controller rejects the commission payload for it and it never writes the lifecycle this retry sets to PROVISIONING.
  private async findFailedCommissionPlanId(zoneId: string, deviceId: string): Promise<string | null> {
    let bestMatch: { planId: string; createdAt: number } | null = null;

    await this.forEachMatchingSagaPlan(zoneId, deviceId, async (_key, plan) => {
      const sagaName = plan.job_class ?? plan.metadata?.saga_name;
      if (sagaName !== 'commission') return;
      if (!(plan.steps ?? []).some((s) => s.status === 'failed')) return;

      const createdAt = Number(plan.created_at ?? 0);
      if (bestMatch && createdAt <= bestMatch.createdAt) return;
      bestMatch = { planId: plan.plan_id ?? deviceId, createdAt };
    });

    return bestMatch?.planId ?? null;
  }

  private async buildCommissionRetryPayload(deviceId: string): Promise<Record<string, unknown>> {
    const ctx = await this.deviceContextService.resolve(deviceId);
    const bmcIp = extractBmcIp(ctx.bmcIp) ?? ctx.bmcIp;
    return {
      device_id: ctx.device.id,
      bmc_ip: bmcIp,
      ...bmcSecretDispatchFields(ctx.bmcSecret),
      boot_device: ctx.device.ipmiBootDeviceOverride ?? 'pxe',
      storage_layouts: {},
    };
  }

  async retryCommissioning(
    zoneId: string,
    deviceId: string,
    device: CommissioningDeviceInput,
  ): Promise<{ success: boolean; message: string }> {
    await this.requireCommissioningDevice(zoneId, deviceId);

    const server = await this.prisma.server.findUnique({ where: { deviceId }, select: { lifecycleStatus: true } });
    if (server?.lifecycleStatus !== ServerLifecycleStatus.FAILED) {
      throw new ConflictException(
        `Device ${deviceId} is not in a failed state (lifecycle: ${server?.lifecycleStatus ?? 'none'}); nothing to retry`,
      );
    }
    const liveLayerId = device.liveOs !== undefined ? await requireLiveLayerId(this.prisma, device.liveOs) : null;

    await this.removeZctrlJob(zoneId, deviceId);
    await this.cancelRedisSagaPlans(zoneId, deviceId);
    await this.recordCancelledAttempt(zoneId, deviceId);

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "Device" WHERE id = ${deviceId} AND "deletedAt" IS NULL FOR UPDATE`;
      const locked = await tx.server.findUnique({ where: { deviceId }, select: { lifecycleStatus: true } });
      if (locked?.lifecycleStatus !== ServerLifecycleStatus.FAILED) {
        throw new ConflictException(`Device ${deviceId} retry already in progress`);
      }
      await resetCommissionJob(tx, deviceId);
      await tx.deployment.updateMany({
        where: { server: { deviceId }, endDate: null },
        data: { endDate: new Date() },
      });
      await tx.device.update({
        where: { id: deviceId },
        data: {
          status: DeviceStatus.PLANNED,
          ...(device.bootDevice !== undefined
            ? { ipmiBootDeviceOverride: ipmiBootDeviceOverride(device.bootDevice) }
            : {}),
        },
      });
      const serverPatch = serverBootOptionsPatch({
        liveLayerId,
        ipxeBuildTarget: device.ipxeBuildTarget,
        purgeTtys: device.purgeTtys,
      });
      if (Object.keys(serverPatch).length > 0) {
        await tx.server.update({ where: { deviceId }, data: serverPatch });
      }
    });
    if (device.ipxeBuildTarget !== undefined) {
      await this.dhcpPublisher.republishForDevice(deviceId);
    }

    try {
      const published = await this.deviceRecordPublisher.writeForDevice(deviceId);
      DeviceRecordPublisher.warnIfPublishSkipped(this.logger, published, 'commission-retry', deviceId);
    } catch (publishErr) {
      this.logger.warn(
        `[Commissioning] device_record publish failed for ${deviceId} on retry ` +
          `(non-fatal; render-on-miss backstop): ${getErrorMessage(publishErr)}`,
      );
    }
    const deviceContext = device.bmcIp ? { bmcIp: device.bmcIp } : undefined;
    await this.zctrlCommissioningService.commissionDevice(deviceId, deviceId, {}, zoneId, deviceContext);
    this.logger.log(`[Commissioning] Retry re-enqueued commission saga for device ${deviceId} (row reused)`);

    return { success: true, message: 'Commissioning retry started' };
  }

  async cancelCommissioning(zoneId: string, deviceId: string): Promise<{ success: boolean; message: string }> {
    await this.requireCommissioningDevice(zoneId, deviceId);

    const server = await this.prisma.server.findUnique({ where: { deviceId }, select: { lifecycleStatus: true } });
    if (server?.lifecycleStatus === ServerLifecycleStatus.INVENTORY) {
      throw new ConflictException(
        `Device ${deviceId} has completed qualification (awaiting acknowledge); cancelling would discard it. ` +
          `Acknowledge or deprovision it instead.`,
      );
    }

    await this.removeZctrlJob(zoneId, deviceId);
    await this.cancelRedisSagaPlans(zoneId, deviceId);
    await this.softDeleteCommissioningDevice(zoneId, deviceId);

    this.logger.log(`[Commissioning] Cancelled commissioning for device=${deviceId}`);
    return { success: true, message: 'Commissioning cancelled' };
  }

  private async softDeleteCommissioningDevice(
    zoneId: string,
    deviceId: string,
    failure: { error: string; reason: LifecycleFailureReason } = {
      error: 'Commissioning discarded',
      reason: 'aborted',
    },
  ): Promise<void> {
    const now = new Date();
    let settled = false;
    const deleted = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.device.updateMany({
        where: { id: deviceId, deletedAt: null },
        data: { deletedAt: now },
      });
      if (count === 0) return false;
      settled = (await settleCommissionJob(tx, deviceId, JobStatus.Failed, { error: failure.error })).count > 0;
      await softDeleteDeviceNetworkAndSecrets(
        tx,
        this.deviceSecretService,
        deviceId,
        { type: DeviceSecretActorType.USER, id: this.contextService.userId },
        'DEVICE_SOFT_DELETED',
        now,
      );
      return true;
    });

    if (!deleted) {
      this.logger.log(`[Commissioning] Device ${deviceId} already soft-deleted; nothing to tear down`);
      return;
    }
    if (settled && this.eventBus) emitCommissionOutcome(this.eventBus, deviceId, { status: 'failed', ...failure });

    this.deviceTelemetrySync.markDirty([deviceId]);
    // awaited: the device_record teardown reads the pointer tracking key, which the sweep below deletes.
    await this.eventEmitter.emitAsync(DeviceLifecycleEvent.SoftDeleted, { deviceId });

    // a soft-deleted device is never revived, so drop everything hub and spoke keyed under its id;
    // several of those keys (e.g. the sealed BMC secret) carry no TTL and would otherwise persist forever.
    try {
      const keys = await scanKeys(this.redis, `${zoneId}:device:${deviceId}:*`);
      if (keys.length > 0) await this.redis.del(...keys);
    } catch (error) {
      this.logger.warn(`[Commissioning] Failed to clear Redis keys for device ${deviceId}: ${getErrorMessage(error)}`);
    }
    this.logger.log(`[Commissioning] Soft-deleted commissioning device ${deviceId} (+ interfaces + IPs)`);
  }

  private async removeZctrlJob(zoneId: string, deviceId: string): Promise<void> {
    await this.sweepZctrlQueue(this.zctrlQueueService.getLifecycleQueue(zoneId), deviceId, (data) =>
      isRecord(data) && 'device_id' in data ? data.device_id === deviceId : false,
    );
  }

  // Enrich has no Device row — cancel sweeps both lifecycle and collection queues by planId.
  // collection.run lands on the collection queue, which removeZctrlJob never sweeps.
  private async cancelEnrichZctrlJobs(zoneId: string, planId: string): Promise<void> {
    const matchesPlan = (data: unknown): boolean => {
      if (!isRecord(data)) return false;
      return data.device_id === planId || data.plan_id === planId || data.job_id === planId;
    };
    await this.sweepZctrlQueue(this.zctrlQueueService.getLifecycleQueue(zoneId), planId, matchesPlan);
    await this.sweepZctrlQueue(this.zctrlQueueService.getCollectionQueue(zoneId), planId, matchesPlan);
  }

  private async sweepZctrlQueue(
    queue: SweepableQueue,
    label: string,
    matches: (data: unknown) => boolean,
  ): Promise<void> {
    try {
      const jobs = await queue.getJobs(['waiting', 'delayed', 'active']);
      for (const job of jobs) {
        if (!matches(job.data)) continue;

        const state = await job.getState();
        if (state === 'active') {
          await job.discard();
          this.logger.warn(
            `[Commissioning] BullMQ job ${job.id} for ${label} is ACTIVE — cannot remove; discarded (no retry)`,
          );
          continue;
        }

        await job.remove();
        this.logger.log(`[Commissioning] Removed BullMQ job ${job.id} for ${label}`);
      }
    } catch (error) {
      this.logger.warn(`[Commissioning] Failed to remove BullMQ job for ${label}: ${getErrorMessage(error)}`);
    }
  }

  private async forEachMatchingSagaPlan(
    zoneId: string,
    deviceId: string,
    fn: (key: string, plan: RawPlan, raw: string) => Promise<void>,
  ): Promise<void> {
    for (const key of await scanKeys(this.redis, REDIS_KEYS.sagaPlan(zoneId))) {
      const raw = await this.redis.get(key);
      if (!raw) continue;
      const parsed = rawPlanSchema.safeParse(JSON.parse(raw));
      if (!parsed.success || !this.planMatchesDevice(parsed.data, deviceId)) continue;
      await fn(key, parsed.data, raw);
    }
  }

  // Applies the change and writes only if the stored plan is still the one that was read. After a miss it re-reads,
  // re-checks that the plan still belongs to the device and re-applies the change, up to PLAN_WRITE_ATTEMPTS times.
  private async updateSagaPlanIfUnchanged(
    key: string,
    read: { raw: string; plan: RawPlan },
    apply: (plan: RawPlan) => boolean,
    stillMatches: (plan: RawPlan) => boolean,
  ): Promise<boolean> {
    let { raw, plan } = read;
    for (let attempt = 1; attempt <= PLAN_WRITE_ATTEMPTS; attempt++) {
      if (!apply(plan)) return false;
      const applied = await this.redis.eval(
        CommissioningService.SET_IF_UNCHANGED_LUA,
        1,
        key,
        raw,
        JSON.stringify(plan),
      );
      if (applied === 1) return true;
      const fresh = await this.redis.get(key);
      if (!fresh) return false;
      const parsed = rawPlanSchema.safeParse(JSON.parse(fresh));
      if (!parsed.success || !stillMatches(parsed.data)) return false;
      raw = fresh;
      plan = parsed.data;
    }
    this.logger.warn(
      `[Commissioning] Gave up writing saga plan ${key} after ${PLAN_WRITE_ATTEMPTS} attempts: the plan kept changing`,
    );
    return false;
  }

  // the retried saga reuses the plan id, so the record of the abandoned attempt has to live on the plan itself
  private async recordCancelledAttempt(zoneId: string, deviceId: string): Promise<void> {
    try {
      const now = Date.now() / 1000;
      await this.forEachMatchingSagaPlan(zoneId, deviceId, async (key, plan, raw) => {
        await this.updateSagaPlanIfUnchanged(
          key,
          { raw, plan },
          (current) => {
            current.steps = [
              ...(current.steps ?? []),
              {
                step_name: CANCELLED_ATTEMPT_STEP,
                operation: 'Cancelled attempt',
                status: 'cancelled',
                started_at: now,
                completed_at: now,
                error: null,
              },
            ];
            return true;
          },
          (current) => this.planMatchesDevice(current, deviceId),
        );
      });
    } catch (error) {
      this.logger.warn(
        `[Commissioning] Failed to record the cancelled attempt for device ${deviceId}: ${getErrorMessage(error)}`,
      );
    }
  }

  private async cancelRedisSagaPlans(zoneId: string, deviceId: string): Promise<void> {
    try {
      let cancelled = 0;
      await this.forEachMatchingSagaPlan(zoneId, deviceId, async (key, plan, raw) => {
        const written = await this.updateSagaPlanIfUnchanged(key, { raw, plan }, markPlanCancelled, (current) =>
          this.planMatchesDevice(current, deviceId),
        );
        if (written) cancelled++;
      });
      if (cancelled > 0)
        this.logger.log(`[Commissioning] Cancelled ${cancelled} Redis saga plans for device ${deviceId}`);
    } catch (error) {
      this.logger.warn(
        `[Commissioning] Failed to cancel Redis saga plans for device ${deviceId}: ${getErrorMessage(error)}`,
      );
    }
  }

  private async composeAddressWithPrefixMask(
    tx: Prisma.TransactionClient,
    ip: string,
    zoneId: string,
  ): Promise<string> {
    const host = ip.includes('/') ? ip.split('/')[0] : ip;
    const rows = await tx.$queryRaw<Array<{ masklen: number }>>(Prisma.sql`
      SELECT masklen(p.prefix) AS masklen
      FROM "Prefix" p
      WHERE p."zoneId" = ${zoneId}
        AND p."deletedAt" IS NULL
        AND ${host}::inet << p.prefix
      ORDER BY masklen(p.prefix) DESC
      LIMIT 1
    `);
    const masklen = rows[0]?.masklen;
    return masklen != null ? `${host}/${Number(masklen)}` : host;
  }
}

@Injectable()
export class OperatorCommissioningService extends CommissioningService {
  protected override async requireZone(zoneId: string): Promise<CommissioningZone> {
    return requireOperatorCommissioningZone(this.prisma, zoneId);
  }
}
