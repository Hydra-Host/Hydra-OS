import { Injectable } from '@nestjs/common';
import { SNMP_DEVICE_SECRET_KINDS } from '@repo/api-client';
import { DeviceSecretKind, DeviceSecretPurpose, type ZoneSecretPurpose } from '@repo/database';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { zoneSnmpDefaultKey } from '@repo/monitoring-common';
import { Logger } from 'src/common/decorators/logger.decorator';
import {
  ConfigAtomWriter,
  TTL_DEVICE_SECRET_SECONDS,
  deviceSecret,
  serverToken,
  type AtomWriteResult,
} from 'src/common/redis';
import { LoggerService } from 'src/logger/logger.service';
import { MonitoringEventsService } from 'src/zctrl/telegraf/monitoring-events.service';
import { DeviceSecretAtomSchema, type DeviceSecretAtom } from './device-secret-atom.schema';
import { type DeviceSecretActor } from './device-secret-audit.service';
import { DeviceSecretService } from './device-secret.service';

export type DeviceSecretAtomWriteResult = { written: boolean; reason?: 'no-secret' | 'stale' | 'suspended' };

export interface DeletedZoneAtoms {
  deviceSecrets: ReadonlyArray<{ deviceId: string; purpose: DeviceSecretPurpose; kind: DeviceSecretKind }>;
  zoneSecretPurposes: readonly ZoneSecretPurpose[];
  serverTokenDeviceIds: readonly string[];
}

const WITHDRAW_BATCH = 1_000;

@Injectable()
export class DeviceSecretAtomPublisher {
  constructor(
    private readonly deviceSecretService: DeviceSecretService,
    private readonly atomWriter: ConfigAtomWriter,
    private readonly events: MonitoringEventsService,
    private readonly telemetrySync: DeviceTelemetrySync,
    @Logger(DeviceSecretAtomPublisher.name) private readonly logger: LoggerService,
  ) {}

  async publishCurrent(
    deviceId: string,
    purpose: DeviceSecretPurpose,
    kind: DeviceSecretKind,
    actor: DeviceSecretActor,
    // `announce: false` when the caller publishes a batch and announces it once through announceChanged
    opts: { requestId?: string | null; announce?: boolean } = {},
  ): Promise<DeviceSecretAtomWriteResult> {
    // only the device's own secret lands here; one without an SNMP secret reads the zone default atom instead
    const sealed = await this.deviceSecretService.getCurrentSealedByKind(deviceId, purpose, kind, actor);
    if (sealed === null) {
      this.logger.log(
        `Skipping sealed-secret atom publish for device ${deviceId} ${purpose}/${kind}: ` +
          `no live, openable secret (none written or invalidated by a zone re-key)`,
      );
      return { written: false, reason: 'no-secret' };
    }

    const value: DeviceSecretAtom = DeviceSecretAtomSchema.parse({
      zoneId: sealed.zoneId,
      zoneKeyId: sealed.zoneKeyId,
      deviceId: sealed.deviceId,
      purpose: sealed.purpose,
      kind: sealed.kind,
      keyGen: sealed.keyGen,
      ephPub: sealed.ephPub,
      ciphertext: sealed.ciphertext,
      tag: sealed.tag,
    });

    const key = deviceSecret(deviceId, purpose, kind);
    const result: AtomWriteResult = await this.atomWriter.writeAtomJson(
      sealed.zoneId,
      key,
      value,
      DeviceSecretAtomSchema,
      TTL_DEVICE_SECRET_SECONDS,
      { request_id: opts.requestId ?? null },
    );
    if (!result.written) {
      this.logger.warn(
        `Skipped sealed-secret atom write (${result.reason ?? 'not-written'}) for device ${deviceId} ` +
          `${purpose}/${kind} (key=${key})`,
      );
      return { written: false, reason: result.reason };
    }
    // the zone controller prefers v3 over v2c, so the superseded kind's atom must go or a downgrade to v2c never lands
    if (purpose === DeviceSecretPurpose.SNMP) {
      const other = kind === DeviceSecretKind.SNMP_V3 ? DeviceSecretKind.SNMP_V2C : DeviceSecretKind.SNMP_V3;
      await this.atomWriter.delKey(sealed.zoneId, deviceSecret(deviceId, purpose, other));
    }
    this.logger.log(
      `Published sealed-secret atom for device ${deviceId} ${purpose}/${kind} ` +
        `(key=${key}, zone=${sealed.zoneId}, keyGen=${sealed.keyGen})`,
    );
    // a render reply answers the zone controller that asked; any other write is news to zone controllers holding the old secret
    if (!opts.requestId && opts.announce !== false) await this.events.devicesChanged(sealed.zoneId, [deviceId]);
    // the telemetry atom tells the zone controller whether the device has its own SNMP secret, which this write may change
    if (purpose === DeviceSecretPurpose.SNMP && !opts.requestId) this.telemetrySync.markDirty([deviceId]);
    return { written: true };
  }

  /** Removes the copies of a zone default that the hub used to write under each device's own SNMP keys. */
  async withdrawSnmp(zoneId: string, deviceIds: readonly string[]): Promise<void> {
    await this.atomWriter.deleteKeys(
      zoneId,
      deviceIds.flatMap((deviceId) =>
        SNMP_DEVICE_SECRET_KINDS.map((kind) => deviceSecret(deviceId, DeviceSecretPurpose.SNMP, kind)),
      ),
    );
  }

  /** The atoms never expire (TTL 0) and no reconcile reads a deleted zone, so they stay until deleted here. */
  async withdrawDeletedZone(zoneId: string, atoms: DeletedZoneAtoms): Promise<number> {
    const keys = [
      ...new Set([
        ...atoms.deviceSecrets.map(({ deviceId, purpose, kind }) => deviceSecret(deviceId, purpose, kind)),
        ...atoms.zoneSecretPurposes.map((purpose) => zoneSnmpDefaultKey(purpose)),
        ...atoms.serverTokenDeviceIds.map((deviceId) => serverToken(deviceId)),
      ]),
    ];
    for (let start = 0; start < keys.length; start += WITHDRAW_BATCH) {
      await this.atomWriter.deleteKeys(zoneId, keys.slice(start, start + WITHDRAW_BATCH));
    }
    this.logger.log(`Withdrew ${keys.length} sealed secret and server_token atom(s) of deleted zone ${zoneId}`);
    return keys.length;
  }

  /** Tells the zone's zone controllers to drop what they resolved for these devices, after a batch of publishes. */
  async announceChanged(zoneId: string, deviceIds: readonly string[]): Promise<void> {
    await this.events.devicesChanged(zoneId, deviceIds);
  }
}
