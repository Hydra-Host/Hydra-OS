import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, type SaveOptions } from '@repo/active-record';
import { type DeviceCoreUpdate, DeviceCoreUpdateSchema } from '@repo/api-client';
import type { DeviceStatus, Prisma } from '@repo/database';
import {
  findTakenDeviceIdentifier,
  liveRackAssignment,
  lockDeviceIdentifiers,
  takenDeviceIdentifierMessage,
} from '@repo/device-domain';
import { sanitizeNickname } from './sanitize-nickname.util';
import { requireZoneOwnership } from './zone-ownership';

const DEVICE_CORE_UPDATE_KEYS = DeviceCoreUpdateSchema.keyof().options;

/** Update keys that only change what the device is shown as: audited, never republished to the zone controllers. */
const DISPLAY_ONLY_FIELDS = ['nickname', 'description'] as const satisfies readonly (keyof DeviceCoreUpdate)[];
type DeviceDisplayField = (typeof DISPLAY_ONLY_FIELDS)[number];
type DeviceCoreField = Exclude<keyof DeviceCoreUpdate, DeviceDisplayField>;

const DEVICE_CORE_FIELDS = DEVICE_CORE_UPDATE_KEYS.filter(
  (key): key is DeviceCoreField => !DISPLAY_ONLY_FIELDS.some((field) => field === key),
);

export interface DeviceCoreValues {
  id: string;
  supplierId: string | null;
  name: string;
  systemSerial: string | null;
  chassisSerial: string | null;
  assetTag: string | null;
  status: DeviceStatus;
  deviceModelId: string | null;
  zoneId: string | null;
  nickname?: string | null;
  description?: string | null;
}

/** The columns an update changed: `fields` drive the telemetry refresh, and the audit line names both lists. */
export interface DeviceCoreChange {
  deviceId: string;
  fields: DeviceCoreField[];
  displayFields: DeviceDisplayField[];
  previousZoneId: string | null;
}

export interface DeviceUpdateResult<R> {
  record: R;
  change: DeviceCoreChange;
}

/** Checks a core update against the other devices, applies the role's patch and saves the record in one transaction. */
export async function saveDeviceCoreUpdate<
  R extends { readonly data: DeviceCoreValues; save(opts?: SaveOptions): Promise<unknown> },
>(record: R, input: DeviceCoreUpdate, applyPatch: () => void): Promise<DeviceUpdateResult<R>> {
  return ActiveRecordRegistry.transaction(async (tx) => {
    const change = await checkDeviceCoreUpdate(record.data, input, tx);
    applyPatch();
    await record.save({ tx });
    return { record, change };
  });
}

/** Copies only the sent DeviceCoreUpdateSchema keys: a role update input also carries its role columns. */
export function buildDeviceCorePatch(input: DeviceCoreUpdate): DeviceCoreUpdate {
  const patch: DeviceCoreUpdate = {};
  const copy = <K extends keyof DeviceCoreUpdate>(key: K) => {
    if (input[key] !== undefined) patch[key] = input[key];
  };
  DEVICE_CORE_UPDATE_KEYS.forEach(copy);
  if (typeof patch.nickname === 'string') patch.nickname = sanitizeNickname(patch.nickname).trim() || null;
  return patch;
}

// Refuses a core update that collides with another device or leaves the device's org or rack.
// Pass the transaction that saves the update: the identifier check only holds while its lock does.
export async function checkDeviceCoreUpdate(
  device: DeviceCoreValues,
  input: DeviceCoreUpdate,
  tx?: Prisma.TransactionClient,
): Promise<DeviceCoreChange> {
  const fields = DEVICE_CORE_FIELDS.filter((field) => input[field] !== undefined && input[field] !== device[field]);
  const displayFields = DISPLAY_ONLY_FIELDS.filter(
    (field) => input[field] !== undefined && input[field] !== device[field],
  );
  const changed = (field: DeviceCoreField) => fields.includes(field);
  const client = tx ?? ActiveRecordRegistry.client;

  const movesTo = changed('zoneId') ? input.zoneId : undefined;
  if (movesTo && !device.supplierId) throw new NotFoundException('Zone not found');

  const identifiers = {
    systemSerial: changed('systemSerial') ? input.systemSerial : null,
    chassisSerial: changed('chassisSerial') ? input.chassisSerial : null,
    assetTag: changed('assetTag') ? input.assetTag : null,
  };
  if (tx) await lockDeviceIdentifiers(tx, identifiers);

  const [taken, model, racked] = await Promise.all([
    findTakenDeviceIdentifier(client, identifiers, device.id),
    changed('deviceModelId') && input.deviceModelId
      ? client.deviceModel.findUnique({ where: { id: input.deviceModelId }, select: { id: true } })
      : { id: device.deviceModelId },
    movesTo
      ? client.deviceRackAssignment.findFirst({
          where: { deviceId: device.id, ...liveRackAssignment },
          select: { id: true },
        })
      : null,
    // The device keeps its supplier, so only that org's zones are valid targets.
    movesTo && device.supplierId ? requireZoneOwnership(client, movesTo, device.supplierId) : null,
  ]);
  if (taken) throw new ConflictException(takenDeviceIdentifierMessage(taken));
  if (!model) throw new NotFoundException('Device model not found');
  if (racked) throw new ConflictException('Unrack the device before moving it to another zone');

  return { deviceId: device.id, fields, displayFields, previousZoneId: device.zoneId };
}
