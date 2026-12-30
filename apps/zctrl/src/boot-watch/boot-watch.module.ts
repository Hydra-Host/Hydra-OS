import { Module } from '@nestjs/common';

import type { BmcCredentials } from '../common/bmc.types';
import { enrichLiveOs } from '../common/redis/redis-keys';
import { RedisService } from '../common/redis/redis.service';
import { ContextLogger } from '../logger/logger.service';
import { OobModule } from '../oob/oob.module';
import { PowerManagementServiceFactory } from '../oob/power/power-management.service';
import { RedfishBootHandler, RedfishDevice } from '../redfish/index.js';
import { getPlanReader } from '../saga-framework/plan-manager-holder';
import { normalizeDiscoveryMac } from '../wire';

import { BootMarkerReader } from './boot-marker-reader';
import type { BootWaitDeps } from './boot-wait';
import { ENRICH_LIVE_OS_TTL_S, ResolvePxeMacsStep, type HostNicProbeFactory } from './steps/resolve-pxe-macs.step';
import { WaitForDhcpOfferStep } from './steps/wait-for-dhcp-offer.step';
import { WaitForIpxeChainStep } from './steps/wait-for-ipxe-chain.step';
import { WaitForLiveContactStep } from './steps/wait-for-live-contact.step';

const hostNicProbeFactory: HostNicProbeFactory = {
  create: (jobId: string, deviceId: string, creds: BmcCredentials) => {
    const device = new RedfishDevice(jobId, deviceId, creds.bmcIp, creds.username, creds.password);
    const handler = new RedfishBootHandler(device, jobId);
    return {
      discover: () => handler.discover(),
      findHostNicMacs: () => handler.findHostNicMacs(),
      findSystemUuid: () => handler.findSystemUuid(),
      tag: () => device.tag(),
    };
  },
};

function waitDeps(logger: ContextLogger): BootWaitDeps {
  return { plans: getPlanReader, logger, timing: {} };
}

@Module({
  imports: [OobModule],
  providers: [
    {
      provide: BootMarkerReader,
      useFactory: (redis: RedisService) => new BootMarkerReader(redis),
      inject: [RedisService],
    },
    {
      provide: ResolvePxeMacsStep,
      useFactory: (markers: BootMarkerReader, logger: ContextLogger, redis: RedisService) =>
        new ResolvePxeMacsStep(hostNicProbeFactory, markers, logger, {
          write: async (mac, override) => {
            await redis.set(enrichLiveOs(normalizeDiscoveryMac(mac)), JSON.stringify(override), ENRICH_LIVE_OS_TTL_S);
          },
          clear: async (mac) => {
            await redis.delete(enrichLiveOs(normalizeDiscoveryMac(mac)));
          },
        }),
      inject: [BootMarkerReader, ContextLogger, RedisService],
    },
    {
      provide: WaitForDhcpOfferStep,
      useFactory: (markers: BootMarkerReader, power: PowerManagementServiceFactory, logger: ContextLogger) =>
        new WaitForDhcpOfferStep(markers, power, waitDeps(logger)),
      inject: [BootMarkerReader, PowerManagementServiceFactory, ContextLogger],
    },
    {
      provide: WaitForIpxeChainStep,
      useFactory: (markers: BootMarkerReader, logger: ContextLogger) =>
        new WaitForIpxeChainStep(markers, waitDeps(logger)),
      inject: [BootMarkerReader, ContextLogger],
    },
    {
      provide: WaitForLiveContactStep,
      useFactory: (markers: BootMarkerReader, logger: ContextLogger) =>
        new WaitForLiveContactStep(markers, waitDeps(logger)),
      inject: [BootMarkerReader, ContextLogger],
    },
  ],
  exports: [BootMarkerReader, ResolvePxeMacsStep, WaitForDhcpOfferStep, WaitForIpxeChainStep, WaitForLiveContactStep],
})
export class BootWatchModule {}
