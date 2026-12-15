import { Module } from '@nestjs/common';
import {
  HostConcurrencyGovernor,
  MonitoringTierTracker,
  moreSevereTier,
  type MonitoringTier,
} from '@repo/monitoring-common';

import { loadTelegrafManagerConfig } from '../../config/telegraf-manager.config';
import { logWarning } from '../../logger';
import { ZctrlProxyClient, undiciTransport } from '../../zctrl/zctrl-proxy.client';
import { CachingDeviceVendorHints } from '../common/device-vendor-hints';
import { RedfishDeviceVendorHints } from '../common/redfish-device-vendor-hints';
import {
  ALL_MEASUREMENTS,
  INFO_MEASUREMENTS,
  buildGroupedScrapePlan,
  buildScrapePlan,
  extractPoints,
} from '../common/scrape-plan.service';
import { BmcCredentialCache, DirectRedfishProbeClient, buildBmcDispatcher } from '../direct-redfish';
import { IpmitoolReader } from '../ipmitool-reader';

import { TargetRegistry } from '../telegraf/target-registry';
import { TargetsModule } from '../telegraf/targets.module';
import { buildGroupIntervalSeconds, withZoneIntervalSeconds } from '../telegraf/telegraf-config';

import { DeviceSensorsController } from './device-sensors.controller';
import { DeviceSensorsService } from './device-sensors.service';
import type { ScrapePlanDeps } from './device-sensors.types';

export function buildDeviceSensorsService(
  registry: TargetRegistry,
  processEnv: NodeJS.ProcessEnv = process.env,
): DeviceSensorsService {
  const env = loadTelegrafManagerConfig(processEnv);
  const dispatcher = buildBmcDispatcher(env.redfishTlsVerify);
  if (!env.redfishTlsVerify) {
    logWarning(
      'bmc certificate verification is off for direct redfish calls; set REDFISH_TLS_VERIFY=true for a ca-trusted fleet',
    );
  }
  const zone = () => registry.zoneConfig()?.config;
  const proxy = new ZctrlProxyClient(undiciTransport(env.zctrlApiUrl, env.credentialsToken));

  const baseIntervals = buildGroupIntervalSeconds();
  const creds = new BmcCredentialCache(proxy, registry);
  const thresholds = () => ({
    degradeAfter: zone()?.degradeAfter ?? env.tierThresholds.degradeAfter,
    unauthorizedAfter: zone()?.unauthorizedAfter ?? env.tierThresholds.unauthorizedAfter,
    suspendAfter: zone()?.suspendAfter ?? env.tierThresholds.suspendAfter,
    recoverSuccesses: zone()?.recoverSuccesses ?? env.tierThresholds.recoverSuccesses,
  });
  // the zone controller sees no bmc outcomes, so tiers are tracked here, per source so one cannot recover the other
  const tiers = new MonitoringTierTracker(thresholds);
  const ipmiTiers = new MonitoringTierTracker(thresholds);

  const createProbe = () => new DirectRedfishProbeClient(creds, tiers, dispatcher, env.simRedfish);
  const vendorHints = new CachingDeviceVendorHints(new RedfishDeviceVendorHints(createProbe()));
  const scrapePlan: ScrapePlanDeps = {
    buildScrapePlan,
    buildGroupedScrapePlan,
    extractPoints,
    allMeasurements: [...ALL_MEASUREMENTS, ...INFO_MEASUREMENTS],
  };

  // Singleton provider -> its governor is process-wide, so the per-host caps bound total BMC load
  // across concurrent scrapes. Fresh probe per collect: authRejected is per scrape.
  return new DeviceSensorsService(vendorHints, createProbe, scrapePlan, {
    ipmi: new IpmitoolReader(creds, ipmiTiers),
    governor: new HostConcurrencyGovernor(() => ({
      redfish: zone()?.redfishHostConcurrency ?? env.hostConcurrency.redfish,
      ipmi: zone()?.ipmiHostConcurrency ?? env.hostConcurrency.ipmi,
    })),
    probeTimeoutSeconds: () => zone()?.probeTimeoutSeconds ?? env.probeTimeoutSeconds,
    tierOf: (deviceId) => {
      const cooldownSeconds = zone()?.halfOpenCooldownSeconds ?? env.halfOpenCooldownSeconds;
      return [tiers, ipmiTiers]
        .filter((tracker) => tracker.has(deviceId))
        .reduce<MonitoringTier | null>(
          (tier, tracker) =>
            moreSevereTier(tier ?? 'full', tracker.tierOf(deviceId, Date.now(), cooldownSeconds * 1000)),
          registry.tierOf(deviceId),
        );
    },
    groupIntervalSeconds: () => withZoneIntervalSeconds(baseIntervals, registry.zoneConfig()),
    sourceDisabled: (source) => zone()?.disabledSources?.includes(source) ?? false,
  });
}

@Module({
  imports: [TargetsModule],
  controllers: [DeviceSensorsController],
  providers: [{ provide: DeviceSensorsService, useFactory: buildDeviceSensorsService, inject: [TargetRegistry] }],
})
export class DeviceSensorsModule {}
