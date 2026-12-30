import { Injectable } from '@nestjs/common';

import type { OwnedDevice } from './owned-device.types';
import { listOwnedDevices, type CachedTarget } from './owned-devices-resolver';
import type { SnmpProbePort } from './snmp-probe';
import type {
  ActiveDevicesPort,
  BmcCredentialsLookupPort,
  DiscoveryTiming,
  InfraTargetsPort,
  PduVendorClassifierPort,
  SensorDemotionPort,
  SnmpCredentialsLookupPort,
  TelegrafConfigWriterLogger,
  ZctrlPartitionerPort,
} from './telegraf-config-writer.types';

export const APP_CLASS_NAME = 'owned-devices-resolver';

export interface OwnedDevicesResolverPorts {
  sensorDemotion?: SensorDemotionPort;
  snmpCreds?: SnmpCredentialsLookupPort;
  snmpProbe?: SnmpProbePort;
  // the zone controller's cache of opened BMC credentials, which keeps an entry until told the device changed
  credentialCache?: { invalidate(deviceId: string): void };
}

@Injectable()
export class OwnedDevicesResolverService {
  private readonly warnedNoScrapeTarget = new Set<string>();
  private readonly warnedUnsafeFields = new Map<string, Set<string>>();
  private readonly targetCache = new Map<string, CachedTarget>();
  private readonly secretsRev = new Map<string, number>();

  constructor(
    private readonly partitioner: ZctrlPartitionerPort,
    private readonly credsLookup: BmcCredentialsLookupPort,
    private readonly activeDevices: ActiveDevicesPort,
    private readonly infraTargets: InfraTargetsPort,
    private readonly pduClassifier: PduVendorClassifierPort,
    private readonly logger: TelegrafConfigWriterLogger,
    private readonly jobId: string = '',
    private readonly ports: OwnedDevicesResolverPorts = {},
  ) {}

  // the hub announced a change to these devices: resolve them again, and scan for any not seen yet
  invalidate(deviceIds: readonly string[]): void {
    for (const deviceId of deviceIds) {
      this.targetCache.delete(deviceId);
      this.secretsChanged(deviceId);
    }
    this.activeDevices.rescan?.();
  }

  // credentials are held until this says otherwise: here by the zone controller's own cache, and by the manager,
  // which reloads a device's secrets when the secrets_rev it is pushed moves
  private secretsChanged(deviceId: string): void {
    this.secretsRev.set(deviceId, (this.secretsRev.get(deviceId) ?? 0) + 1);
    this.ports.credentialCache?.invalidate(deviceId);
  }

  listOwned(timing: DiscoveryTiming): Promise<OwnedDevice[]> {
    return listOwnedDevices({
      partitioner: this.partitioner,
      credsLookup: this.credsLookup,
      activeDevices: this.activeDevices,
      infraTargets: this.infraTargets,
      pduClassifier: this.pduClassifier,
      ...this.ports,
      logger: this.logger,
      jobId: this.jobId,
      appClassName: APP_CLASS_NAME,
      warnedNoScrapeTarget: this.warnedNoScrapeTarget,
      warnedUnsafeFields: this.warnedUnsafeFields,
      targetCache: this.targetCache,
      secretsRev: this.secretsRev,
      onTargetChanged: (deviceId) => this.secretsChanged(deviceId),
      timing,
    });
  }
}
