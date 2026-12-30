import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PersistedDeviceSecretPurposeSchema, SNMP_DEVICE_SECRET_KINDS } from '@repo/api-client';
import {
  DeviceRole,
  DeviceSecretKind,
  DeviceSecretPurpose,
  Prisma,
  TagObjectType,
  ZoneNetworkType,
} from '@repo/database';
import type { BootIntent } from '@repo/hub-zctrl-protocol';
import { deviceRoleSlug } from '@repo/lifecycle';
import { isLiveOsSlug, type ResolvedLiveOs } from '@repo/utils';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import {
  ConfigAtomWriter,
  deviceLookup,
  devicePointers,
  deviceRecord,
  deviceSecret,
  deviceTelemetry,
  netplanConfig,
  type DeviceLookupKind,
} from 'src/common/redis';
import { resolveOperatorNetplanOverride } from 'src/devices/netplan/netplan-override';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { commissionBootOptions } from 'src/utils/commission-job-payload';
import { z } from 'zod';
import { resolveLocationEastWestNetworkType } from '../common/zone-east-west-network-type';
import type { IpxeIdentifierBundle } from '../types/render-request.types';
import {
  BOOT_INTENT_TTL_HOURS_CONFIG,
  DEFAULT_BOOT_INTENT_TTL_HOURS,
  deriveBootIntent,
  OPEN_BOOT_INTENT_LIFECYCLE_JOB_WHERE,
  OPEN_COMMISSION_JOB_WHERE,
  OPEN_QUALIFY_RUN_DEVICE_WHERE,
  openQualifyRun,
} from './boot-intent';
import { DeviceRecordSchema, type DeviceRecord } from './device-record.schema';
import { identifierBundleFor, usableIdentifier, type IdentifierBundle } from './identifier-bundle';
import { IdentifierOwnershipService } from './identifier-ownership.service';
import { LiveOsReader } from './live-os.reader';
import { placeholderIdFromBundle } from './placeholder-id';

export const TTL_PLACEHOLDER_DEVICE_RECORD_SECONDS = 24 * 60 * 60;

const trackingKeySchema = z.array(z.string());

const orphanRecordSchema = z.object({ is_placeholder: DeviceRecordSchema.shape.is_placeholder });

const MAX_PREDECESSOR_INCARNATIONS = 50;

const BOOT_INTENT_REFRESH_PAGE = 200;

export const PUBLISHED_DEVICE_ROLES: ReadonlySet<DeviceRole> = new Set([DeviceRole.Server]);

export type DeviceRecordWriteResult = { written: boolean; reason?: string };

const deviceRecordSelect = {
  id: true,
  status: true,
  role: true,
  lastJobId: true,
  ipmiBootDeviceOverride: true,
  netplanOverride: true,
  server: { select: { lifecycleStatus: true, purgeTtys: true, netplanOverride: true } },
  // before the qualify claim creates the Server row, the open commission job holds the operator boot options
  jobs: {
    where: OPEN_COMMISSION_JOB_WHERE,
    select: { id: true, job: true },
    take: 1,
  },
  lifecycleJobs: {
    where: OPEN_BOOT_INTENT_LIFECYCLE_JOB_WHERE,
    orderBy: { createdAt: 'desc' },
    take: 1,
    select: { id: true, jobType: true },
  },
  zoneId: true,
  zone: { select: { networkType: true } },
  serial: true,
  systemSerial: true,
  systemUuid: true,
  chassisSerial: true,
  baseboardSerial: true,
  deviceModel: {
    select: { slug: true, liveKernelParams: true, model: true, manufacturer: { select: { name: true } } },
  },
  solConfig: { select: { optimalPort: true, baudRate: true, resolvedPort: true, resolvedBaud: true } },
  interfaces: {
    where: { deletedAt: null },
    select: {
      macAddress: true,
      mgmtOnly: true,
      ipAddresses: { where: { deletedAt: null }, select: { address: true } },
    },
  },
} as const satisfies Prisma.DeviceSelect;

type DeviceRecordRow = Prisma.DeviceGetPayload<{ select: typeof deviceRecordSelect }>;

// TagAssignment is polymorphic (objectType/objectId), so the device select cannot carry it — tags come from a second query.
const deviceTagAssignmentSelect = { tag: { select: { slug: true } } } as const satisfies Prisma.TagAssignmentSelect;

type TaggedDevice = {
  tagAssignments: Array<Prisma.TagAssignmentGetPayload<{ select: typeof deviceTagAssignmentSelect }>>;
};

// Soft-deleted NICs stay in: their MACs may still be pointer keys, and the compare-and-delete makes over-listing harmless.
const teardownIdentifierSelect = {
  id: true,
  zoneId: true,
  serial: true,
  systemSerial: true,
  systemUuid: true,
  chassisSerial: true,
  baseboardSerial: true,
  interfaces: { select: { macAddress: true, mgmtOnly: true } },
} as const satisfies Prisma.DeviceSelect;

// Every lifecycle hook that mutates boot-relevant state goes through writeForDevice so the iPXE chain never reads stale identifiers.
@Injectable()
export class DeviceRecordPublisher {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly atomWriter: ConfigAtomWriter,
    private readonly liveOsReader: LiveOsReader,
    private readonly ownership: IdentifierOwnershipService,
    private readonly configService: ConfigService,
    @Logger(DeviceRecordPublisher.name) private readonly logger: LoggerService,
  ) {}

  static warnIfPublishSkipped(
    logger: LoggerService,
    result: DeviceRecordWriteResult,
    opLabel: string,
    deviceId: string,
    jobId?: string,
  ): void {
    if (result.written) {
      return;
    }
    if (result.reason === 'role-not-published') {
      logger.log(
        `Skipped device_record publish for ${opLabel} of ${deviceId}: role is not in the publish allow-list (expected for infra roles); proceeding with reboot`,
        jobId,
      );
      return;
    }
    logger.warn(
      `Skipped device_record publish for ${opLabel} of ${deviceId} (reason: ${result.reason ?? 'unknown'}); the boot may read a stale device_record (render-on-miss is the backstop)`,
      jobId,
    );
  }

  async writeForDevice(
    deviceId: string,
    opts: { requestId?: string | null; supersedePlaceholders?: boolean } = {},
  ): Promise<DeviceRecordWriteResult> {
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId, deletedAt: null },
      select: deviceRecordSelect,
    });
    if (!device) {
      throw new NotFoundException(`Device ${deviceId} not found`);
    }
    if (!device.zoneId) {
      throw new BadRequestException(`Device ${device.id} is not assigned to a zone`);
    }
    // role=null IS an commissioning record — always publishable (per-caller opt-in would let republish paths serve a stale boot record).
    const isCommissioning = device.role == null;
    if (!isCommissioning && !PUBLISHED_DEVICE_ROLES.has(device.role)) {
      this.logger.log(
        `Skipping device_record publish for device ${device.id}: role ${device.role} is not in the publish allow-list`,
      );
      return { written: false, reason: 'role-not-published' };
    }
    if (opts.supersedePlaceholders) {
      await this.retireShadowingPlaceholders(device.zoneId, device);
    }

    const locationNetworkType = await resolveLocationEastWestNetworkType(this.prisma, device.zoneId);
    const isVpc = device.zone?.networkType === ZoneNetworkType.VPC;
    const deploymentOs = await this.resolveDeploymentOs(device.id);
    const liveOs = await this.liveOsReader.forDevice(device.id);
    const tagAssignments = await this.loadDeviceTagAssignments(device.id);
    const bootIntent = deriveBootIntent(
      {
        lifecycleJob: device.lifecycleJobs[0] ?? openQualifyRun(device),
        commissionJob: device.jobs[0] ?? null,
        rescue:
          deploymentOs.deploymentId !== null && isLiveOsSlug(deploymentOs.rescue)
            ? { deploymentId: deploymentOs.deploymentId }
            : null,
      },
      Date.now(),
      this.bootIntentTtlMs,
    );
    const record: DeviceRecord = buildRecord(
      { ...device, tagAssignments },
      locationNetworkType,
      isVpc,
      deploymentOs,
      resolveOperatorNetplanOverride(device),
      liveOs,
      bootIntent,
    );
    const bundle = identifierBundleFor(device);

    const result = await this.write(device.zoneId, record, bundle, {
      requestId: opts.requestId ?? null,
      ttlSeconds: 0,
    });
    return result;
  }

  // an intent ends BOOT_INTENT_TTL_HOURS after its publish, so each open one is written again before it ends
  async refreshOpenBootIntents(): Promise<{ refreshed: number; failed: number }> {
    const where: Prisma.DeviceWhereInput = {
      deletedAt: null,
      zoneId: { not: null },
      OR: [
        { lifecycleJobs: { some: OPEN_BOOT_INTENT_LIFECYCLE_JOB_WHERE } },
        { jobs: { some: OPEN_COMMISSION_JOB_WHERE } },
        OPEN_QUALIFY_RUN_DEVICE_WHERE,
        // superset of the live-os rescue check: writeForDevice derives the intent again
        { server: { deployments: { some: { endDate: null, rescueLayerId: { not: null } } } } },
      ],
    };
    let refreshed = 0;
    let failed = 0;
    let cursor: string | undefined;
    for (;;) {
      const page = await this.prisma.device.findMany({
        where,
        select: { id: true },
        orderBy: { id: 'asc' },
        take: BOOT_INTENT_REFRESH_PAGE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      for (const device of page) {
        try {
          if ((await this.writeForDevice(device.id)).written) refreshed += 1;
        } catch (error) {
          failed += 1;
          this.logger.warn(`boot intent refresh failed for ${device.id}: ${getErrorMessage(error)}`);
        }
      }
      if (page.length < BOOT_INTENT_REFRESH_PAGE) return { refreshed, failed };
      cursor = page[page.length - 1]?.id;
    }
  }

  // Never throws: callers republish after a committed DB write, which a publish failure must not fail.
  async republishBestEffort(
    logger: LoggerService,
    deviceId: string,
    opLabel: string,
    requestId?: string,
  ): Promise<void> {
    try {
      const result = await this.writeForDevice(deviceId, { requestId });
      DeviceRecordPublisher.warnIfPublishSkipped(logger, result, opLabel, deviceId, requestId);
    } catch (error) {
      logger.warn(
        `Failed to republish device_record for ${opLabel} of ${deviceId}: ${getErrorMessage(error)}`,
        requestId,
      );
    }
  }

  async writePlaceholder(
    bundle: IpxeIdentifierBundle,
    params: { buildarch: string | null; zoneId: string; requestId?: string | null },
  ): Promise<{ id: string; result: DeviceRecordWriteResult }> {
    if (!hasAnyIdentifier(bundle)) {
      throw new BadRequestException('Placeholder device_record requires at least one identifier');
    }
    const id = placeholderIdFromBundle(bundle);
    const liveOs = await this.liveOsReader.forZone(params.zoneId);
    const record: DeviceRecord = {
      id,
      is_placeholder: true,
      status: null,
      role: null,
      installed_os: null,
      rescue_os: null,
      live_os: liveOs.slug,
      live_os_source: liveOs.source,
      platform_tags: platformTagsOf(null),
      device_type: null,
      live_kernel_params: [],
      netplan: null,
      serial_port_recommended: null,
      serial_baud_recommended: null,
      purge_ttys: false,
      location_network_type: null,
      is_vpc: false,
      last_job_id: null,
      buildarch: params.buildarch,
      bootIntent: null,
    };
    const result = await this.write(params.zoneId, record, bundle, {
      requestId: params.requestId ?? null,
      ttlSeconds: TTL_PLACEHOLDER_DEVICE_RECORD_SECONDS,
    });
    if (!result.written) {
      this.logger.warn(
        `SKIPPED placeholder device_record (id=${id}, zone=${params.zoneId}): ${result.reason ?? 'unknown'}; ` +
          `Redis retains the existing record/pointers`,
      );
      return { id, result };
    }
    this.logger.log(
      `Wrote placeholder device_record (id=${id}, zone=${params.zoneId}, buildarch=${params.buildarch ?? 'null'})`,
    );
    return { id, result };
  }

  // Must never throw — runs from a fire-and-forget listener; missing row/zoneId are logged no-ops.
  async delete(deviceId: string): Promise<void> {
    const device = await this.prisma.device.findUnique({ where: { id: deviceId }, select: teardownIdentifierSelect });
    if (!device) {
      this.logger.log(`device_record teardown skipped: device ${deviceId} row not found (nothing to tear down)`);
      return;
    }
    if (!device.zoneId) {
      this.logger.log(
        `device_record teardown skipped for device ${device.id}: no zone assigned, so no zone-prefixed atoms could exist`,
      );
      return;
    }
    await this.teardown(device.zoneId, device.id, pointerKeysFor(identifierBundleFor(device)));
  }

  async deleteTombstones(zoneId: string, deviceIds: string[]): Promise<{ tornDown: number; failed: number }> {
    if (deviceIds.length === 0) return { tornDown: 0, failed: 0 };
    const rows = await this.prisma.device.findMany({
      where: { id: { in: deviceIds } },
      select: teardownIdentifierSelect,
    });
    const rowsById = new Map(rows.map((row) => [row.id, row]));
    let tornDown = 0;
    let failed = 0;
    for (const deviceId of deviceIds) {
      const row = rowsById.get(deviceId);
      try {
        await this.teardown(zoneId, deviceId, row ? pointerKeysFor(identifierBundleFor(row)) : []);
        tornDown += 1;
      } catch (error) {
        failed += 1;
        this.logger.warn(
          `Failed to withdraw device atoms for tombstone ${deviceId} in zone ${zoneId}: ${getErrorMessage(error)}`,
        );
      }
    }
    return { tornDown, failed };
  }

  // Placeholders carry a TTL and have no DB row, so the orphan sweep must never tear them down; a malformed envelope throws rather than deleting blind.
  async deleteOrphan(zoneId: string, deviceId: string): Promise<'deleted' | 'placeholder'> {
    const record = await this.atomWriter.readAtom(zoneId, deviceRecord(deviceId), orphanRecordSchema);
    if (record?.is_placeholder) return 'placeholder';
    await this.teardown(zoneId, deviceId, []);
    return 'deleted';
  }

  // Pointers go first so a crash between the two calls leaves the tracking key for the next reconciler pass.
  private async teardown(zoneId: string, deviceId: string, fallbackPointerKeys: string[]): Promise<void> {
    let trackedPointerKeys: string[];
    try {
      trackedPointerKeys = (await this.atomWriter.readJson(zoneId, devicePointers(deviceId), trackingKeySchema)) ?? [];
    } catch (error) {
      this.logger.warn(
        `Tracking key for device ${deviceId} unreadable; falling back to identifiers: ${getErrorMessage(error)}`,
      );
      trackedPointerKeys = [];
    }
    const pointerKeys = [...new Set([...trackedPointerKeys, ...fallbackPointerKeys])];
    const pointersDeleted = await this.atomWriter.deleteKeysIfValue(zoneId, pointerKeys, deviceId);

    const ownedKeys = ownedAtomKeysFor(deviceId);
    await this.atomWriter.writeMulti(
      zoneId,
      ownedKeys.map((key) => ({ op: 'del' as const, key })),
    );
    this.logger.log(
      `Withdrew device atoms for ${deviceId} (zone=${zoneId}, atoms=${ownedKeys.length}, pointers=${pointersDeleted}/${pointerKeys.length})`,
    );
  }

  // The zone controller takes the first pointer hit (data-NIC mac before ipmi_mac), so a placeholder outranks a BMC-only row.
  // Must run before the publish, which repoints shared keys and would hide the placeholder as their owner.
  private async retireShadowingPlaceholders(zoneId: string, device: DeviceRecordRow): Promise<void> {
    const bmcMacs = device.interfaces.flatMap((i) => (i.mgmtOnly && i.macAddress ? [i.macAddress] : []));
    let predecessors: Awaited<ReturnType<DeviceRecordPublisher['loadPredecessors']>> = [];
    if (bmcMacs.length > 0) {
      try {
        predecessors = await this.loadPredecessors(device.id, bmcMacs);
      } catch (error) {
        this.logger.warn(
          `Could not query predecessor incarnations for device ${device.id}, skipping placeholder retirement: ${getErrorMessage(error)}`,
        );
        return;
      }
    }

    const candidateKeys = [
      ...new Set([device, ...predecessors].flatMap((row) => pointerKeysFor(identifierBundleFor(row)))),
    ];
    let owners: Array<string | null>;
    try {
      owners = await this.atomWriter.readStrings(zoneId, candidateKeys);
    } catch (error) {
      this.logger.warn(
        `Could not read pointer owners for device ${device.id} (zone=${zoneId}), skipping placeholder retirement: ${getErrorMessage(error)}`,
      );
      return;
    }
    const ownerIds = new Set(owners.filter((owner): owner is string => owner !== null && owner !== device.id));
    for (const ownerId of ownerIds) {
      try {
        const record = await this.atomWriter.readAtom(zoneId, deviceRecord(ownerId), orphanRecordSchema);
        if (!record?.is_placeholder) continue;
        const seen = candidateKeys.filter((_, i) => owners[i] === ownerId);
        await this.teardown(zoneId, ownerId, seen);
        this.logger.log(`Retired placeholder ${ownerId} shadowing device ${device.id} (zone=${zoneId})`);
      } catch (error) {
        this.logger.warn(
          `Could not retire placeholder ${ownerId} shadowing device ${device.id}: ${getErrorMessage(error)}`,
        );
      }
    }
  }

  private loadPredecessors(deviceId: string, bmcMacs: string[]) {
    return this.prisma.device.findMany({
      where: {
        id: { not: deviceId },
        deletedAt: { not: null },
        interfaces: {
          some: { OR: bmcMacs.map((mac) => ({ macAddress: { equals: mac, mode: 'insensitive' as const } })) },
        },
      },
      select: teardownIdentifierSelect,
      orderBy: { deletedAt: 'desc' },
      take: MAX_PREDECESSOR_INCARNATIONS,
    });
  }

  // Pointer rotation runs under WATCH/MULTI so stale pointers (NIC swap, BMC reseat) are DEL'd in the same transaction that adds new ones.
  private async write(
    zoneId: string,
    record: DeviceRecord,
    bundle: IdentifierBundle,
    opts: { requestId: string | null; ttlSeconds: number },
  ): Promise<DeviceRecordWriteResult> {
    // Record envelope first — a failure skips pointer rotation, so pointers never reference a missing key.
    const writeResult = await this.atomWriter.writeAtomJson(
      zoneId,
      deviceRecord(record.id),
      record,
      DeviceRecordSchema,
      opts.ttlSeconds,
      { request_id: opts.requestId },
    );
    if (!writeResult.written) {
      this.logger.debug(
        `Skipped pointer rotation for device id=${record.id} (zone=${zoneId}) — record write was ${writeResult.reason}`,
      );
      return { written: false, reason: writeResult.reason };
    }

    const newPointerKeys = pointerKeysFor(bundle);
    const { writableKeys } = await this.ownership.decide(zoneId, String(record.id), newPointerKeys);
    const newPointerSet = new Set(newPointerKeys);
    let stalePointerCount = 0;

    // Mutator is pure so it's safe to re-run on WATCH retry; only side effect is stalePointerCount for the log.
    const result = await this.atomWriter.watchAndExecMulti<string[]>(
      zoneId,
      devicePointers(record.id),
      trackingKeySchema,
      (current) => {
        const previousPointerKeys = current ?? [];
        const stalePointerKeys = previousPointerKeys.filter((key) => !newPointerSet.has(key));
        stalePointerCount = stalePointerKeys.length;

        const extraOps: Array<{ op: 'set' | 'del'; key: string; value?: string; ttl?: number }> = [];
        for (const staleKey of stalePointerKeys) {
          extraOps.push({ op: 'del', key: staleKey });
        }
        for (const pointerKey of writableKeys) {
          extraOps.push({
            op: 'set',
            key: pointerKey,
            value: String(record.id),
            ttl: opts.ttlSeconds > 0 ? opts.ttlSeconds : undefined,
          });
        }
        return { value: writableKeys, extraOps };
      },
      opts.ttlSeconds,
    );

    const staleLabel = stalePointerCount > 0 ? `, removed ${stalePointerCount} stale pointer(s)` : '';
    this.logger.log(
      `Published device_record for id=${record.id} (zone=${zoneId}, pointers=${writableKeys.length}${staleLabel}, attempts=${result.attempts}, ttl=${opts.ttlSeconds > 0 ? `${opts.ttlSeconds}s` : 'none'})`,
    );
    return { written: true };
  }

  private async resolveDeploymentOs(
    deviceId: string,
  ): Promise<{ installed: string | null; rescue: string | null; deploymentId: string | null }> {
    const deployment = await this.prisma.deployment.findFirst({
      where: { server: { deviceId }, endDate: null },
      orderBy: { startDate: 'desc' },
      select: {
        id: true,
        baseLayer: { select: { slug: true } },
        rescueLayer: { select: { slug: true } },
      },
    });
    if (!deployment) return { installed: null, rescue: null, deploymentId: null };
    return {
      installed: deployment.baseLayer?.slug ?? null,
      rescue: deployment.rescueLayer?.slug ?? null,
      deploymentId: deployment.id,
    };
  }

  private get bootIntentTtlMs(): number {
    const hours = parseInt(String(this.configService.get(BOOT_INTENT_TTL_HOURS_CONFIG) ?? ''), 10);
    return (Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_BOOT_INTENT_TTL_HOURS) * 3_600_000;
  }

  private loadDeviceTagAssignments(deviceId: string): Promise<TaggedDevice['tagAssignments']> {
    return this.prisma.tagAssignment.findMany({
      where: { objectType: TagObjectType.DEVICE, objectId: deviceId },
      select: deviceTagAssignmentSelect,
    });
  }
}

function buildRecord(
  device: DeviceRecordRow & TaggedDevice,
  locationNetworkType: string | null,
  isVpc: boolean,
  deploymentOs: { installed: string | null; rescue: string | null },
  netplan: string | null,
  liveOs: ResolvedLiveOs,
  bootIntent: BootIntent | null,
): DeviceRecord {
  return {
    id: device.id,
    is_placeholder: false,
    status: device.server?.lifecycleStatus ?? device.status ?? null,
    role: deviceRoleSlug(device.role),
    installed_os: deploymentOs.installed,
    rescue_os: deploymentOs.rescue,
    live_os: liveOs.slug,
    live_os_source: liveOs.source,
    platform_tags: platformTagsOf(device),
    device_type: device.deviceModel?.slug ?? null,
    live_kernel_params: device.deviceModel?.liveKernelParams ?? [],
    netplan,
    serial_port_recommended: device.solConfig?.resolvedPort ?? device.solConfig?.optimalPort ?? null,
    serial_baud_recommended: device.solConfig?.resolvedBaud ?? device.solConfig?.baudRate ?? null,
    purge_ttys:
      (device.server ? device.server.purgeTtys : commissionBootOptions(device.jobs[0]?.job).purgeTtys) ?? false,
    location_network_type: locationNetworkType,
    is_vpc: isVpc,
    last_job_id: device.lastJobId ?? null,
    buildarch: null,
    bootIntent,
  };
}

function platformTagsOf(device: TaggedDevice | null): string[] {
  if (!device) return [];
  const slugs = new Set<string>();
  for (const { tag } of device.tagAssignments) {
    if (tag.slug) slugs.add(tag.slug.toLowerCase());
  }
  return [...slugs].sort();
}

const POINTER_KINDS: ReadonlyArray<{ kind: DeviceLookupKind; bundleField: keyof IpxeIdentifierBundle }> = [
  { kind: 'mac', bundleField: 'mac' },
  { kind: 'ipmi_mac', bundleField: 'ipmi_mac' },
  { kind: 'system_uuid', bundleField: 'system_uuid' },
  { kind: 'serial', bundleField: 'serial' },
  { kind: 'chassis_serial', bundleField: 'chassis_serial' },
  { kind: 'board_serial', bundleField: 'board_serial' },
];

// purpose SNMP pairs only with the SNMP kinds and every other purpose only with the rest (refineDeviceSecretMaterial)
const SNMP_KINDS: ReadonlySet<string> = new Set(SNMP_DEVICE_SECRET_KINDS);
const ATOM_SECRET_KINDS = Object.values(DeviceSecretKind).filter((kind) => !SNMP_KINDS.has(kind));

// Only hub-published per-device atoms; zone-controller-owned and other modules' device:{id}:* keys are never touched.
export function ownedAtomKeysFor(deviceId: string): string[] {
  const secretKeys = PersistedDeviceSecretPurposeSchema.options.flatMap((purpose) =>
    (purpose === DeviceSecretPurpose.SNMP ? SNMP_DEVICE_SECRET_KINDS : ATOM_SECRET_KINDS).map((kind) =>
      deviceSecret(deviceId, purpose, kind),
    ),
  );
  return [
    deviceRecord(deviceId),
    deviceTelemetry(deviceId),
    devicePointers(deviceId),
    netplanConfig(deviceId, 'live'),
    netplanConfig(deviceId, 'deploy'),
    ...secretKeys,
  ];
}

function pointerKeysFor(bundle: IdentifierBundle): string[] {
  const keys = new Set<string>();
  for (const { kind, bundleField } of POINTER_KINDS) {
    const value = bundle[bundleField];
    if (isUsableLookupValue(value)) {
      keys.add(deviceLookup(kind, value));
    }
  }
  for (const ifaceMac of bundle.interface_macs ?? []) {
    if (isUsableLookupValue(ifaceMac)) {
      keys.add(deviceLookup('mac', ifaceMac));
    }
  }
  return [...keys];
}

function hasAnyIdentifier(bundle: IdentifierBundle): boolean {
  const hasPrimary = POINTER_KINDS.some(({ bundleField }) => {
    return isUsableLookupValue(bundle[bundleField]);
  });
  return hasPrimary || (bundle.interface_macs ?? []).some(isUsableLookupValue);
}

function isUsableLookupValue(value: string | undefined): value is string {
  return usableIdentifier(value) !== undefined;
}
