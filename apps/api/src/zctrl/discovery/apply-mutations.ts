import {
  type InterfaceLinkType,
  type InterfaceType,
  JobType,
  Prisma,
  ServerLifecycleStatus,
  ZoneNetworkType,
} from '@repo/database';
import { formatMacAddress } from '@repo/database/extensions/mac-address';
import { deviceModelSlug } from '@repo/device-domain';
import { TERMINAL_PHASES } from '@repo/lifecycle';
import { guidStorageForms, guidsEqual, normalizeGuid, sleep, slugify } from '@repo/utils';
import { randomUUID } from 'node:crypto';
import { getErrorMessage } from 'src/common/error-utils';
import { ensureIpAddress } from 'src/common/ipam/ensure-ip-address';
import { clearStaleNatMappings, ensureNatMapping } from 'src/common/ipam/ensure-nat-mapping';
import { OBSERVE_ENFORCE_MODES } from 'src/common/observe-enforce-mode';
import { isPoolTimeout, isTransactionConflict } from 'src/common/transaction-retry';
import { deviceOwningOrganizationId } from 'src/common/zone-ownership';
import type { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { OPEN_JOB_STATUSES } from 'src/utils/settle-commission-job';
import type {
  CollectorNameV2,
  DeviceMutation,
  GpuUpsert,
  InterfaceUpsert,
  MutationUpserts,
  PciDeviceUpsert,
} from './collectors/collector.types';
import type { InterfaceNameResolver } from './collectors/interface-name';
import { LIFECYCLE_RESET_FROM } from './composers/lifecycle.composer';

export const NETWORK_ROW_HELD_CODE = 'NETWORK_ROW_HELD';
export const DISCOVERY_NETWORK_ROWS_MODE_ENV = 'HYDRAOS_DISCOVERY_NETWORK_ROWS_MODE';
export const DISCOVERY_NETWORK_ROWS_MODES = OBSERVE_ENFORCE_MODES;
export type NetworkRowsMode = 'apply' | 'observe' | 'hold';

interface ApplyMutationsOptions {
  maxRetries?: number;
  baseBackoffMs?: number;
  resolveInterfaceName?: InterfaceNameResolver;
  networkRows?: NetworkRowsMode;
  jobId?: string;
}

// two interface names the run's name map does not relate reported one MAC: `owner` keeps it, `twin` is stored without one
export interface InterfaceMacClash {
  owner: string;
  twin: string;
  macAddress: string;
}

// 13 bind params per row; 500 rows is 6.5k, well inside Postgres's 65535 cap.
const PCI_CHUNK = 500;

export interface ApplyMutationIssue {
  code:
    | 'GUID_CHANGED'
    | 'GUID_MOVED'
    | 'NAME_HELD'
    | 'MANUFACTURER_CREATED'
    | 'DEVICE_MODEL_CREATED'
    | typeof NETWORK_ROW_HELD_CODE;
  severity: 'WARN' | 'INFO';
  // the collector the issue stems from; absent on the interface issues, which are ib_data's
  collector?: CollectorNameV2;
  detail: string;
}

export interface ApplyMutationsResult {
  deviceUpdateKeys: string[];
  upsertCounts: Record<string, number>;
  interfaceMacClashes: InterfaceMacClash[];
  issues: ApplyMutationIssue[];
  attempts: number;
}

export async function applyMutations(
  prisma: PrismaClient,
  deviceId: string,
  mutation: DeviceMutation,
  logger: LoggerService,
  options: ApplyMutationsOptions = {},
): Promise<ApplyMutationsResult> {
  const maxRetries = options.maxRetries ?? 3;
  const baseBackoffMs = options.baseBackoffMs ?? 50;
  const resolveInterfaceName = options.resolveInterfaceName ?? ((name) => name);
  const networkRows = options.networkRows ?? 'apply';

  const { value: result, attempts } = await runWithTransactionRetry(
    prisma,
    'applyMutations',
    deviceId,
    logger,
    { maxRetries, baseBackoffMs, timeout: 30_000, maxWait: 10_000, jobId: options.jobId },
    (tx) => runMutation(tx, deviceId, mutation, resolveInterfaceName, logger, networkRows),
  );

  // after commit: the device-effects hook fans out transitions on this write, which must not fire for a rolled-back tx
  if (mutation.resetLifecycle) {
    await resetLifecycleIfIdle(prisma, deviceId, logger, {
      jobId: options.jobId,
      maxRetries,
      baseBackoffMs,
    });
  }

  return { ...result, attempts };
}

async function runWithTransactionRetry<T>(
  prisma: PrismaClient,
  label: string,
  deviceId: string,
  logger: LoggerService,
  options: { maxRetries: number; baseBackoffMs: number; timeout: number; maxWait: number; jobId?: string },
  txFn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<{ value: T; attempts: number }> {
  let attempt = 0;

  while (true) {
    attempt += 1;
    try {
      const value = await prisma.$transaction(txFn, {
        timeout: options.timeout,
        maxWait: options.maxWait,
      });
      return { value, attempts: attempt };
    } catch (error) {
      if (attempt > options.maxRetries || !isRetryable(error)) {
        throw error;
      }
      const backoff = options.baseBackoffMs * 2 ** (attempt - 1);
      logger.warn(
        `${label} retryable failure (attempt ${attempt}/${options.maxRetries}) for device ${deviceId}: ${getErrorMessage(error)} — retrying in ${backoff}ms`,
        options.jobId,
      );
      await sleep(backoff);
    }
  }
}

async function resetLifecycleIfIdle(
  prisma: PrismaClient,
  deviceId: string,
  logger: LoggerService,
  options: { jobId?: string; maxRetries: number; baseBackoffMs: number },
): Promise<boolean> {
  const { value } = await runWithTransactionRetry(
    prisma,
    'resetLifecycleIfIdle',
    deviceId,
    logger,
    {
      maxRetries: options.maxRetries,
      baseBackoffMs: options.baseBackoffMs,
      timeout: 15_000,
      maxWait: 10_000,
      jobId: options.jobId,
    },
    async (tx) => {
      // FOR UPDATE (not NO KEY UPDATE) conflicts with FK KEY SHARE taken by concurrent INSERT INTO
      // LifecycleJob, Job, and Deployment; Device-before-Server matches the repo-wide lock order.
      const [lockedDevice] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Device" WHERE id = ${deviceId} AND "deletedAt" IS NULL FOR UPDATE
      `;
      if (!lockedDevice) return false;

      const [lockedServer] = await tx.$queryRaw<{ id: string; lifecycleStatus: ServerLifecycleStatus }[]>`
        SELECT id, "lifecycleStatus" FROM "Server" WHERE "deviceId" = ${deviceId} FOR UPDATE
      `;
      if (!lockedServer || !LIFECYCLE_RESET_FROM.includes(lockedServer.lifecycleStatus)) {
        return false;
      }

      const activeRental = await tx.deployment.findFirst({
        where: { serverId: lockedServer.id, endDate: null },
        select: { id: true },
      });
      if (activeRental) {
        logger.log(
          `Skipping discovery lifecycle reset for device ${deviceId} (${lockedServer.lifecycleStatus}): active rental ${activeRental.id}`,
          options.jobId,
        );
        return false;
      }

      const openLifecycleJob = await tx.lifecycleJob.findFirst({
        where: {
          deviceId,
          phase: { notIn: [...TERMINAL_PHASES] },
          ...(options.jobId ? { NOT: { id: options.jobId, jobType: JobType.InventoryCollection } } : {}),
        },
        select: { id: true, jobType: true, phase: true },
      });
      if (openLifecycleJob) {
        logger.log(
          `Skipping discovery lifecycle reset for device ${deviceId} (${lockedServer.lifecycleStatus}): open lifecycle job ${openLifecycleJob.id} (${openLifecycleJob.jobType}, ${openLifecycleJob.phase})`,
          options.jobId,
        );
        return false;
      }

      const openLegacyJob = await tx.job.findFirst({
        where: { deviceId, status: { in: OPEN_JOB_STATUSES } },
        select: { id: true, jobType: true, status: true },
      });
      if (openLegacyJob) {
        logger.log(
          `Skipping discovery lifecycle reset for device ${deviceId} (${lockedServer.lifecycleStatus}): open job ${openLegacyJob.id} (${openLegacyJob.jobType}, ${openLegacyJob.status})`,
          options.jobId,
        );
        return false;
      }

      const updated = await tx.server.updateMany({
        where: { deviceId, lifecycleStatus: { in: LIFECYCLE_RESET_FROM } },
        data: { lifecycleStatus: ServerLifecycleStatus.INVENTORY },
      });
      return updated.count > 0;
    },
  );
  return value;
}

async function runMutation(
  tx: Prisma.TransactionClient,
  deviceId: string,
  mutation: DeviceMutation,
  resolveInterfaceName: InterfaceNameResolver,
  logger: LoggerService,
  networkRows: NetworkRowsMode,
): Promise<Omit<ApplyMutationsResult, 'attempts'>> {
  const upsertCounts: Record<string, number> = {};
  const interfaceMacClashes: InterfaceMacClash[] = [];
  const issues: ApplyMutationIssue[] = [];

  if (mutation.deviceUpdate && Object.keys(mutation.deviceUpdate).length > 0) {
    await tx.device.update({
      where: { id: deviceId },
      data: mutation.deviceUpdate,
    });
  }

  if (mutation.deviceModel) {
    const device = await tx.device.findUnique({ where: { id: deviceId }, select: { deviceModelId: true } });
    const manufacturerName = mutation.deviceModel.manufacturer.trim();
    const modelName = mutation.deviceModel.model.trim();
    const manufacturerSlug = slugify(manufacturerName);
    if (device && !device.deviceModelId && manufacturerSlug) {
      // catalog slugs do not all follow slugify, so a slug miss falls back to the trimmed lower-case name
      const findManufacturer = () => tx.$queryRaw<{ id: string; name: string }[]>`
        SELECT id, name
        FROM "Manufacturer"
        WHERE slug = ${manufacturerSlug}
        OR lower(trim(name)) = ${manufacturerName.toLowerCase()}
        ORDER BY (slug = ${manufacturerSlug}) DESC NULLS LAST
        LIMIT 1
      `;
      let [manufacturer] = await findManufacturer();
      if (!manufacturer) {
        // skipDuplicates: a concurrent commit that adds the row first empties this insert instead of failing it
        [manufacturer] = await tx.manufacturer.createManyAndReturn({
          data: [{ name: manufacturerName, slug: manufacturerSlug }],
          skipDuplicates: true,
          select: { id: true, name: true },
        });
        if (manufacturer) {
          issues.push({
            code: 'MANUFACTURER_CREATED',
            severity: 'INFO',
            collector: 'ghw_product',
            detail: `Device ${deviceId} added manufacturer "${manufacturerName}" (${manufacturerSlug}) to the catalog`,
          });
        } else {
          [manufacturer] = await findManufacturer();
        }
      }
      if (!manufacturer) throw new Error(`Manufacturer "${manufacturerName}" is neither in the catalog nor insertable`);
      // the catalog derives a model slug from its own manufacturer name, not the SMBIOS one
      const modelSlug = deviceModelSlug(manufacturer.name, modelName);
      const manufacturerId = manufacturer.id;
      const findModel = () => tx.$queryRaw<{ id: string }[]>`
        SELECT id
        FROM "DeviceModel"
        WHERE slug = ${modelSlug}
        OR ("manufacturerId" = ${manufacturerId} AND lower(trim(model)) = ${modelName.toLowerCase()})
        ORDER BY (slug = ${modelSlug}) DESC NULLS LAST
        LIMIT 1
      `;
      let [model] = await findModel();
      if (!model) {
        [model] = await tx.deviceModel.createManyAndReturn({
          data: [{ manufacturerId, model: modelName, slug: modelSlug }],
          skipDuplicates: true,
          select: { id: true },
        });
        if (model) {
          issues.push({
            code: 'DEVICE_MODEL_CREATED',
            severity: 'INFO',
            collector: 'ghw_product',
            detail: `Device ${deviceId} added device model "${manufacturer.name} ${modelName}" (${modelSlug}) to the catalog`,
          });
        } else {
          [model] = await findModel();
        }
      }
      if (!model) throw new Error(`Device model "${modelSlug}" is neither in the catalog nor insertable`);
      await tx.device.update({ where: { id: deviceId }, data: { deviceModelId: model.id } });
      upsertCounts['deviceModel:linked'] = 1;
    }
  }

  if (mutation.serverUpdate && Object.keys(mutation.serverUpdate).length > 0) {
    const { count } = await tx.server.updateMany({ where: { deviceId }, data: mutation.serverUpdate });
    if (count === 0) upsertCounts['serverUpdate:skipped'] = 1;
  }

  await upsertChildren(tx, deviceId, mutation.upserts, {
    counts: upsertCounts,
    interfaceMacClashes,
    issues,
    pciDevicesPartial: mutation.pciDevicesPartial === true,
    resolveInterfaceName,
    logger,
    networkRows,
  });

  return {
    deviceUpdateKeys: Object.keys(mutation.deviceUpdate ?? {}),
    upsertCounts,
    interfaceMacClashes,
    issues,
  };
}

async function upsertChildren(
  tx: Prisma.TransactionClient,
  deviceId: string,
  upserts: MutationUpserts | undefined,
  {
    counts,
    interfaceMacClashes,
    issues,
    pciDevicesPartial,
    resolveInterfaceName,
    logger,
    networkRows,
  }: {
    counts: Record<string, number>;
    interfaceMacClashes: InterfaceMacClash[];
    issues: ApplyMutationIssue[];
    pciDevicesPartial: boolean;
    resolveInterfaceName: InterfaceNameResolver;
    logger: LoggerService;
    networkRows: NetworkRowsMode;
  },
): Promise<void> {
  if (!upserts) return;

  if (upserts.cpus?.length) {
    for (const cpu of upserts.cpus) {
      await tx.cpu.upsert({
        where: { deviceId_socketIndex: { deviceId, socketIndex: cpu.socketIndex } },
        create: { deviceId, ...cpu },
        update: cpu,
      });
    }
    counts.cpus = upserts.cpus.length;
  }

  if (upserts.gpus?.length) {
    await upsertGpus(tx, deviceId, upserts.gpus);
    counts.gpus = upserts.gpus.length;

    // Sweep GPUs this scan didn't report. Empty nvidia reports (CC-mode / no driver)
    // emit no upserts, so skip rather than dropping the count to zero.
    const reportedIndexes = upserts.gpus.map((gpu) => gpu.index);
    const { count: removed } = await tx.gpu.deleteMany({
      where: { deviceId, index: { notIn: reportedIndexes } },
    });
    if (removed > 0) counts['gpus:removed'] = removed;

    // NvlinkEdge endpoints are bare indices with only a Device FK — dropping a Gpu
    // cascades nothing, so sweep edges whose either endpoint is gone.
    const { count: edgesRemoved } = await tx.nvlinkEdge.deleteMany({
      where: {
        deviceId,
        OR: [{ sourceGpuIndex: { notIn: reportedIndexes } }, { targetGpuIndex: { notIn: reportedIndexes } }],
      },
    });
    if (edgesRemoved > 0) counts['nvlinkEdges:removed'] = edgesRemoved;
  }

  if (upserts.storageDrives?.length) {
    for (const drive of upserts.storageDrives) {
      await tx.storageDrive.upsert({
        where: { deviceId_name: { deviceId, name: drive.name } },
        create: { deviceId, ...drive },
        update: drive,
      });
    }
    counts.storageDrives = upserts.storageDrives.length;

    // Sweep drives this scan didn't report. Gated on a non-empty report so a missing
    // collector doesn't wipe inventory.
    const reported = upserts.storageDrives.map((drive) => drive.name);
    const { count: removed } = await tx.storageDrive.deleteMany({
      where: { deviceId, name: { notIn: reported } },
    });
    if (removed > 0) counts['storageDrives:removed'] = removed;
  }

  if (upserts.memoryConfig) {
    await tx.memoryConfig.upsert({
      where: { deviceId },
      create: { deviceId, ...upserts.memoryConfig },
      update: upserts.memoryConfig,
    });
    counts.memoryConfig = 1;
  }

  // One device fetch backs both the IP-address scope and VPC name-authority (a VPC row is seeded with its MAC, so the
  // stored name is authoritative). Memoized, so repeat calls across interfaces and natMappings reuse the one query.
  type DeviceContext = { scope: { organizationId: string; zoneId: string | null } | null; nameAuthoritative: boolean };
  let deviceContext: DeviceContext | undefined;
  const resolveDeviceContext = async (): Promise<DeviceContext> => {
    if (deviceContext !== undefined) return deviceContext;
    const device = await tx.device.findUnique({
      where: { id: deviceId },
      select: { supplierId: true, zoneId: true, zone: { select: { organizationId: true, networkType: true } } },
    });
    const nameAuthoritative = device?.zone?.networkType === ZoneNetworkType.VPC;
    const organizationId = device ? deviceOwningOrganizationId(device) : null;
    const scope = organizationId ? { organizationId, zoneId: device?.zoneId ?? null } : null;
    deviceContext = { scope, nameAuthoritative };
    return deviceContext;
  };

  // a network row that discovery would create or change on a device outside commissioning
  const noteNetworkRow = (detail: string): void => {
    const held = networkRows === 'hold';
    const text = `${held ? 'REFUSED' : 'WOULD REFUSE'}: ${detail}`;
    if (!held) logger.warn(text);
    issues.push({ code: NETWORK_ROW_HELD_CODE, severity: held ? 'WARN' : 'INFO', collector: 'ip_a', detail: text });
  };

  if (upserts.interfaces?.length) {
    // Rows written earlier in this pass: a later interface reporting the same MAC or GUID must not take them over.
    const writtenIds = new Set<string>();
    const reportedGuidKeys = new Set<string>();
    for (const upsert of upserts.interfaces) {
      const key = upsert.keepStoredValues ? normalizeGuid(upsert.guid) : null;
      if (key !== null) reportedGuidKeys.add(key);
    }
    const rowSelect = { id: true, name: true, type: true, guid: true, linkType: true, macAddress: true } as const;
    for (const upsert of upserts.interfaces) {
      const { ipAddresses, keepStoredValues, ...iface } = upsert;
      const data = { ...iface };
      const guidForms = keepStoredValues ? guidStorageForms(data.guid) : [];

      const byName = await tx.interface.findFirst({
        where: { deviceId, name: data.name, deletedAt: null },
        select: rowSelect,
      });
      // In InfiniBand zones the GUID is the port's identity: after a driver renumbering the row follows its GUID,
      // not its mlx5_N name, or descriptions, cables and IPs would silently swap between ports.
      const byGuid =
        guidForms.length > 0
          ? await tx.interface.findFirst({
              where: {
                deviceId,
                deletedAt: null,
                guid: { in: guidForms, mode: 'insensitive' },
                ...(byName ? { id: { not: byName.id } } : {}),
              },
              select: rowSelect,
            })
          : null;
      const byMac = data.macAddress ? await findMacOwner(tx, deviceId, data.macAddress, byName?.id) : null;

      let target = byName;
      let macOwnerId: string | null = null;
      if (keepStoredValues) {
        const reportedKey = normalizeGuid(data.guid);
        const nameRowKey = normalizeGuid(byName?.guid);
        // The name row steps aside only when its own GUID is reported later in this pass and will reclaim a name.
        const nameRowReclaims =
          byName !== null && nameRowKey !== null && nameRowKey !== reportedKey && reportedGuidKeys.has(nameRowKey);
        if (byGuid && writtenIds.has(byGuid.id)) {
          logger.warn(
            `Interface ${data.name} on device ${deviceId} repeats GUID ${data.guid} already written this pass`,
          );
          data.guid = null;
        } else if (byGuid && (!byName || nameRowReclaims)) {
          if (byName) await tx.interface.update({ where: { id: byName.id }, data: { name: `__tmp__${byName.id}` } });
          target = byGuid;
        } else if (byGuid && byName) {
          const detail =
            `Interface ${data.name} on device ${deviceId} reports GUID ${data.guid}, stored on ${byGuid.name}; ` +
            `${byName.name} keeps GUID ${byName.guid} until that port reports again`;
          logger.warn(detail);
          issues.push({ code: 'NAME_HELD', severity: 'WARN', detail });
          data.name = byGuid.name;
          target = byGuid;
        } else if (nameRowReclaims) {
          if (networkRows !== 'hold') {
            await tx.interface.update({ where: { id: byName.id }, data: { name: `__tmp__${byName.id}` } });
          }
          target = null;
        }
      }
      if (byMac && !byName && !writtenIds.has(byMac.id) && target === null) {
        target = byMac;
        // VPC names are authoritative — the row was seeded with this MAC, so keep the stored name.
        const { nameAuthoritative } = await resolveDeviceContext();
        if (nameAuthoritative) data.name = byMac.name;
      } else if (
        byMac &&
        !byName &&
        target === null &&
        resolveInterfaceName(byMac.name) === resolveInterfaceName(data.name)
      ) {
        // the same NIC under its kernel name and its udev altname: one row, carrying the udev name
        target = byMac;
        data.name = resolveInterfaceName(data.name);
      } else if (byMac && target?.id !== byMac.id) {
        // The partial unique index (deviceId, lower(macAddress)) would abort the whole transaction.
        interfaceMacClashes.push({ owner: byMac.name, twin: data.name, macAddress: byMac.macAddress });
        data.macAddress = null;
        macOwnerId = byMac.id;
      }

      let holdMac = false;
      if (networkRows !== 'apply') {
        if (target === null) {
          noteNetworkRow(`new interface ${data.name} on device ${deviceId}`);
          if (networkRows === 'hold') {
            for (const address of ipAddresses ?? []) {
              noteNetworkRow(`IP address ${address} on interface ${data.name} of device ${deviceId}`);
              counts['ipAddresses:held'] = (counts['ipAddresses:held'] ?? 0) + 1;
            }
            continue;
          }
        } else if (data.macAddress !== undefined && !sameMac(data.macAddress, target.macAddress)) {
          noteNetworkRow(
            `MAC of interface ${data.name} on device ${deviceId} changes ${target.macAddress ?? 'none'} -> ${data.macAddress ?? 'none'}`,
          );
          holdMac = networkRows === 'hold';
        }
      }

      if (keepStoredValues && target?.guid && data.guid && !guidsEqual(target.guid, data.guid)) {
        const detail = `Interface ${data.name} on device ${deviceId}: guid changed ${target.guid} -> ${data.guid}`;
        logger.warn(detail);
        issues.push({ code: 'GUID_CHANGED', severity: 'WARN', detail });
      }

      if (guidForms.length > 0) {
        await clearGuidHeldElsewhere(tx, deviceId, data.name, guidForms, issues, logger);
      }

      const writeData = holdMac ? omitMacAddress(data) : data;
      const row = target
        ? await tx.interface.update({
            where: { id: target.id },
            data: keepStoredValues ? keepStoredInterfaceValues(writeData, target) : writeData,
            select: { id: true },
          })
        : await tx.interface.create({ data: { deviceId, ...data }, select: { id: true } });
      writtenIds.add(row.id);
      // addresses follow the MAC: a MAC-less twin never takes an address off the row netplan can match
      const interfaceId = macOwnerId ?? row.id;

      if (ipAddresses?.length) {
        const { scope } = await resolveDeviceContext();
        if (scope) {
          for (const address of ipAddresses) {
            const outcome = await ensureIpAddress(tx, {
              address,
              interfaceId,
              deviceId,
              organizationId: scope.organizationId,
              zoneId: scope.zoneId,
              dryRun: networkRows === 'hold',
            });
            const changesRow = outcome === 'created' || outcome === 'attached';
            if (changesRow && networkRows !== 'apply') {
              noteNetworkRow(`IP address ${address} on interface ${data.name} of device ${deviceId}`);
            }
            const bucket =
              outcome === 'invalid' || outcome === 'assigned-elsewhere'
                ? `ipAddresses:${outcome}`
                : changesRow && networkRows === 'hold'
                  ? 'ipAddresses:held'
                  : 'ipAddresses';
            counts[bucket] = (counts[bucket] ?? 0) + 1;
          }
        } else {
          counts['ipAddresses:no-org'] = (counts['ipAddresses:no-org'] ?? 0) + ipAddresses.length;
        }
      }
    }
    counts.interfaces = upserts.interfaces.length;
  }

  if (upserts.natMappings?.length) {
    const { scope } = await resolveDeviceContext();
    if (scope) {
      for (const mapping of upserts.natMappings) {
        const outcome = await ensureNatMapping(tx, {
          ...mapping,
          organizationId: scope.organizationId,
          deviceId,
          dryRun: networkRows === 'hold',
        });
        if (outcome === 'linked' && networkRows !== 'apply') {
          noteNetworkRow(`NAT mapping ${mapping.outsideAddress} -> ${mapping.insideAddress} on device ${deviceId}`);
        }
        const bucket =
          outcome === 'linked' && networkRows === 'hold'
            ? 'natMappings:held'
            : outcome === 'linked' || outcome === 'unchanged'
              ? 'natMappings'
              : `natMappings:${outcome}`;
        counts[bucket] = (counts[bucket] ?? 0) + 1;
      }
    } else {
      counts['natMappings:no-org'] = (counts['natMappings:no-org'] ?? 0) + upserts.natMappings.length;
    }
  }

  if (upserts.natMappingsObserved && networkRows !== 'hold') {
    const cleared = await clearStaleNatMappings(
      tx,
      deviceId,
      (upserts.natMappings ?? []).map((m) => m.outsideAddress),
    );
    if (cleared) counts['natMappings:cleared'] = cleared;
  }

  if (upserts.firmwares?.length) {
    for (const fw of upserts.firmwares) {
      await tx.deviceFirmware.upsert({
        where: { deviceId_type: { deviceId, type: fw.type } },
        create: { deviceId, ...fw },
        update: fw,
      });
    }
    counts.firmwares = upserts.firmwares.length;
  }

  if (upserts.pciDevices?.length) {
    const { written, removed } = await upsertPciDevices(tx, deviceId, upserts.pciDevices, pciDevicesPartial);
    counts.pciDevices = written;
    if (removed > 0) counts['pciDevices:removed'] = removed;
    if (pciDevicesPartial) counts['pciDevices:prune-skipped'] = 1;
  }

  if (upserts.uefiBootEntries?.length) {
    for (const entry of upserts.uefiBootEntries) {
      await tx.uefiBootEntry.upsert({
        where: {
          deviceId_bootOptionReference: { deviceId, bootOptionReference: entry.bootOptionReference },
        },
        create: { deviceId, ...entry },
        update: entry,
      });
    }
    counts.uefiBootEntries = upserts.uefiBootEntries.length;
  }

  if (upserts.nvlinkEdges?.length) {
    for (const edge of upserts.nvlinkEdges) {
      await tx.nvlinkEdge.upsert({
        where: {
          deviceId_sourceGpuIndex_targetGpuIndex: {
            deviceId,
            sourceGpuIndex: edge.sourceGpuIndex,
            targetGpuIndex: edge.targetGpuIndex,
          },
        },
        create: { deviceId, ...edge },
        update: edge,
      });
    }
    counts.nvlinkEdges = upserts.nvlinkEdges.length;
  }

  if (upserts.solConfig) {
    await tx.deviceSolConfig.upsert({
      where: { deviceId },
      create: { deviceId, ...upserts.solConfig },
      update: upserts.solConfig,
    });
    counts.solConfig = 1;
  }
}

// Canonicalised like the write extension stores it, so a hyphen/uppercase report still finds its row.
async function findMacOwner(
  tx: Prisma.TransactionClient,
  deviceId: string,
  macAddress: string,
  excludeId: string | undefined,
): Promise<{
  id: string;
  name: string;
  macAddress: string;
  type: InterfaceType | null;
  guid: string | null;
  linkType: InterfaceLinkType | null;
} | null> {
  const row = await tx.interface.findFirst({
    where: {
      deviceId,
      deletedAt: null,
      macAddress: { equals: formatMacAddress(macAddress), mode: 'insensitive' },
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    select: { id: true, name: true, type: true, guid: true, linkType: true },
  });
  return row ? { ...row, macAddress } : null;
}

// Typed on every GpuUpsert key, so a new field fails the build instead of skipping the batched upsert.
export const GPU_COLUMN_TYPES: Record<keyof GpuUpsert, string> = {
  index: 'integer',
  model: 'text',
  vendor: '"GpuVendor"',
  uuid: 'text',
  vbiosVersion: 'text',
  serial: 'text',
  pciBusId: 'text',
  memoryTotalMb: 'integer',
  eccEnabled: 'boolean',
  pcieLinkGen: 'integer',
  pcieLinkWidth: 'integer',
  powerLimitW: 'numeric',
  powerLimitMaxW: 'numeric',
  driverVersion: 'text',
  computeCapability: 'text',
  architecture: 'text',
  migMode: 'boolean',
  migProfile: 'text',
  ccMode: '"GpuCcMode"',
};

function isGpuColumn(key: string): key is keyof GpuUpsert {
  return Object.hasOwn(GPU_COLUMN_TYPES, key);
}

/** Batched Gpu upsert: one INSERT … ON CONFLICT per distinct field set (one per scan in practice), not one per card. */
async function upsertGpus(tx: Prisma.TransactionClient, deviceId: string, gpus: GpuUpsert[]): Promise<void> {
  // ON CONFLICT can't touch a row twice, so fold repeats of an index the way sequential upserts applied them:
  // each report's defined fields in order, the later winning. Undefined fields stay untouched, as with Prisma.
  const byIndex = new Map<number, Partial<Record<keyof GpuUpsert, unknown>>>();
  for (const gpu of gpus) {
    const folded = { ...byIndex.get(gpu.index) };
    for (const [key, value] of Object.entries(gpu)) {
      if (value === undefined) continue;
      if (!isGpuColumn(key)) throw new Error(`Gpu upsert for device ${deviceId} carries unknown field ${key}`);
      folded[key] = value;
    }
    byIndex.set(gpu.index, folded);
  }

  const bySet = new Map<string, { columns: (keyof GpuUpsert)[]; rows: Partial<Record<keyof GpuUpsert, unknown>>[] }>();
  for (const row of byIndex.values()) {
    const columns = (Object.keys(row) as (keyof GpuUpsert)[]).sort();
    const key = columns.join(',');
    const group = bySet.get(key) ?? { columns, rows: [] };
    group.rows.push(row);
    bySet.set(key, group);
  }

  const now = new Date();
  for (const { columns, rows } of bySet.values()) {
    const values = rows.map(
      (row) =>
        Prisma.sql`(${randomUUID()}, ${deviceId}, ${Prisma.join(
          columns.map(
            (column) => Prisma.sql`CAST(${row[column] ?? null}::text AS ${Prisma.raw(GPU_COLUMN_TYPES[column])})`,
          ),
        )}, ${now}, ${now})`,
    );
    const columnList = Prisma.raw(columns.map((column) => `"${column}"`).join(', '));
    const updates = Prisma.raw(
      [...columns, 'updatedAt'].map((column) => `"${column}" = EXCLUDED."${column}"`).join(', '),
    );
    await tx.$executeRaw`
      INSERT INTO "Gpu" ("id", "deviceId", ${columnList}, "createdAt", "updatedAt")
      VALUES ${Prisma.join(values)}
      ON CONFLICT ("deviceId", "index") DO UPDATE SET ${updates}
    `;
  }
}

/** Batched PciDevice upsert via raw SQL. Write every EXCLUDED column; prune stale `updatedAt` only when `rows` is the whole bus. */
async function upsertPciDevices(
  tx: Prisma.TransactionClient,
  deviceId: string,
  rows: PciDeviceUpsert[],
  partial: boolean,
): Promise<{ written: number; removed: number }> {
  // ON CONFLICT can't touch the same row twice in one statement; last wins.
  const deduped = [...new Map(rows.map((pci) => [pci.address, pci])).values()];
  const now = new Date();

  for (let i = 0; i < deduped.length; i += PCI_CHUNK) {
    const values = deduped.slice(i, i + PCI_CHUNK).map(
      (pci) => Prisma.sql`(
        ${randomUUID()}, ${deviceId}, ${pci.address}, ${pci.vendorId}, ${pci.vendorName ?? null},
        ${pci.productId}, ${pci.productName ?? null}, ${pci.className ?? null}, ${pci.subclassName ?? null},
        ${pci.driver ?? null}, ${pci.subsystemVendorId ?? null}, ${pci.subsystemProductId ?? null}, ${now}
      )`,
    );

    await tx.$executeRaw`
      INSERT INTO "PciDevice" (
        "id", "deviceId", "address", "vendorId", "vendorName", "productId", "productName",
        "className", "subclassName", "driver", "subsystemVendorId", "subsystemProductId", "updatedAt"
      )
      VALUES ${Prisma.join(values)}
      ON CONFLICT ("deviceId", "address") DO UPDATE SET
        "vendorId"           = EXCLUDED."vendorId",
        "vendorName"         = EXCLUDED."vendorName",
        "productId"          = EXCLUDED."productId",
        "productName"        = EXCLUDED."productName",
        "className"          = EXCLUDED."className",
        "subclassName"       = EXCLUDED."subclassName",
        "driver"             = EXCLUDED."driver",
        "subsystemVendorId"  = EXCLUDED."subsystemVendorId",
        "subsystemProductId" = EXCLUDED."subsystemProductId",
        "updatedAt"          = EXCLUDED."updatedAt"
    `;
  }

  if (partial) return { written: deduped.length, removed: 0 };

  // devices that left the bus: card pulled, reseated, vfio renumbering
  const { count: removed } = await tx.pciDevice.deleteMany({
    where: { deviceId, updatedAt: { lt: now } },
  });

  return { written: deduped.length, removed };
}

function isRetryable(error: unknown): boolean {
  return isTransactionConflict(error) || isPoolTimeout(error);
}

type InterfaceWrite = Omit<InterfaceUpsert, 'ipAddresses' | 'keepStoredValues'>;

function omitMacAddress(data: InterfaceWrite): InterfaceWrite {
  const { macAddress: _held, ...rest } = data;
  return rest;
}

// A GUID is burned into one HCA: a live row on another device still carrying it is a card that moved, and
// leaving it would put that port into the wrong tenant's partition.
async function clearGuidHeldElsewhere(
  tx: Prisma.TransactionClient,
  deviceId: string,
  name: string,
  guidForms: string[],
  issues: ApplyMutationIssue[],
  logger: LoggerService,
): Promise<void> {
  const stale = await tx.interface.findMany({
    where: { deletedAt: null, deviceId: { not: deviceId }, guid: { in: guidForms, mode: 'insensitive' } },
    select: { id: true, name: true, guid: true, device: { select: { name: true } } },
  });
  for (const row of stale) {
    await tx.interface.update({ where: { id: row.id }, data: { guid: null } });
    const detail =
      `GUID ${row.guid} reported by ${name} on device ${deviceId} was still on ${row.name} ` +
      `of device ${row.device.name}; cleared there`;
    logger.warn(detail);
    issues.push({ code: 'GUID_MOVED', severity: 'WARN', detail });
  }
}

// Identity fields survive a null report; link state is written through, nulls included, so a dead port
// never keeps showing ACTIVE. A port that now runs Ethernet cannot keep an InfiniBand type label.
export function keepStoredInterfaceValues(
  data: InterfaceWrite,
  stored: { type: InterfaceType | null; linkType?: InterfaceLinkType | null },
): InterfaceWrite {
  const reportedEthernet = data.linkType === 'ETHERNET';
  const storedInfinibandType = stored.type?.startsWith('INFINIBAND_') === true;
  return {
    ...data,
    guid: data.guid ?? undefined,
    linkType: data.linkType ?? undefined,
    type: stored.type === null ? (data.type ?? undefined) : reportedEthernet && storedInfinibandType ? null : undefined,
    maxSpeedGbps: data.maxSpeedGbps ?? undefined,
    pciDeviceId: data.pciDeviceId ?? undefined,
  };
}

function sameMac(reported: string | null, stored: string | null): boolean {
  if (reported === null || stored === null) return reported === stored;
  return formatMacAddress(reported).toLowerCase() === formatMacAddress(stored).toLowerCase();
}
