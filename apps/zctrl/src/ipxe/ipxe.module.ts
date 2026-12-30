import { Module, type DynamicModule, type Provider, type Type } from '@nestjs/common';

import { makeJobId } from '../bullmq/job-id';
import { BULLMQ_QUEUE_FACTORY, BullmqQueueService, type BullmqQueueFactory } from '../bullmq/queue.service';
import {
  BOOT_MARKER_TTL_S,
  type IpxeChainMarker,
  type IpxeGiveupMarker,
  type LiveKernelIpMarker,
} from '../common/redis/boot-markers.schema';
import { liveKernelIp } from '../common/redis/redis-keys';
import { RedisService } from '../common/redis/redis.service';
import { createRealBullmqQueueFactory } from '../composition/bullmq-factories';
import { getAtom, type EnqueueRenderRequest } from '../device-record/atom/atom-fetcher';
import { deployTokenAtomSchema } from '../device-record/atom/deploy-token.schema';
import type { DeviceRecord } from '../device-record/device-record.schema';
import {
  DEVICE_RECORD_CACHE,
  DEVICE_RECORD_RENDER_ENQUEUER,
  DeviceRecordService,
} from '../device-record/device-record.service';
import { createOwnAddressCheck } from '../device-record/own-addresses';
import { createClientBindingDeps, createTokenBearingGuard } from '../device-record/token-bearing-wiring';
import { DeviceService, type AtomFetcherLike, type GetLiveNetplanFn } from '../devices/device.service';
import { getLeaderConfig } from '../leader-election/leader-election.config';
import { logDebug, logError, logInfo, logWarning } from '../logger/logger.service';
import {
  getPlanReader,
  PLAN_PERSISTER_PROVIDER,
  type PlanPersisterProvider,
} from '../saga-framework/plan-manager-holder';
import { deviceDeployToken, deviceIpxeUrl, ipxeChainHit, ipxeGiveup, normalizeDiscoveryMac } from '../wire';
import { fetchLiveNetplanForInitrd } from '../zctrl-network/initrd-netplan';
import { NetplanAtomService } from '../zctrl-network/netplan-atom.service';
import { ZctrlIpResolutionService } from '../zctrl-network/zctrl-ip-resolution.service';
import { NETPLAN_KERNEL_PARAMS_FACTORY, type NetplanKernelParamsFactory } from '../zctrl-network/zctrl-network.module';
import { canFetchDeviceTokenAtom, deviceTokenAtomValueSchema } from '../zone-crypto/device-token-atom-open';
import { ZoneCryptoModule } from '../zone-crypto/zone-crypto.module';
import { ZoneCryptoService } from '../zone-crypto/zone-crypto.service';

import {
  createChainCallerBinding,
  IPXE_CHAIN_CALLER_BINDING,
  type ChainCallerBindingPort,
} from './chain-caller-binding';
import { ChainRateLimitService } from './chain-rate-limit.service';
import {
  ChainService,
  IPXE_INVENTORY_TRIGGER,
  IPXE_INVENTORY_TRIGGER_LOGGER,
  IPXE_KERNEL_NETWORK_BUILDER,
  IPXE_LIVE_OS_OVERRIDE_LOOKUP,
  IPXE_REDIS_IPXE_URL_LOOKUP,
  IPXE_RENDERER,
  IPXE_TOKEN_BEARING_GUARD,
  type InventoryTrigger,
  type KernelNetworkBuilder,
  type LiveOsOverrideLookup,
  type RedisIpxeUrlLookup,
  type TokenBearingGuardPort,
} from './chain.service';
import { NO_KERNEL_NETWORK, type InventoryTriggerLogger } from './chain.types';
import { enrichLiveOsOverrideLookup } from './enrich-live-os-override';
import { IpxeTemplateRenderer, type DeployTokenAtomFetcher } from './ipxe-renderer.service';
import { getIpxeConfig } from './ipxe.config';
import {
  IPXE_CHAIN_HIT_RECORDER,
  IPXE_GIVEUP_RECORDER,
  IPXE_PENDING_DEVICE_REGISTRAR,
  IpxeController,
  type ChainHitRecorder,
  type GiveupRecorder,
  type PendingDeviceRegistrar,
} from './ipxe.controller';
import { isFallbackDhcpNetplan } from './netplan-fallback';

export const IPXE_RENDER_REQUEST_ENQUEUER = Symbol('IpxeRenderRequestEnqueuer');

export interface IpxeModuleOptions {
  enqueueRenderRequest?: EnqueueRenderRequest;
  enqueueRenderRequestToken?: Type<unknown> | symbol | string;
}

const ipxeRendererProvider: Provider = {
  provide: IPXE_RENDERER,
  useFactory: (redis: RedisService, enqueueRenderRequest: EnqueueRenderRequest) => {
    const config = getIpxeConfig();
    const fetcher: DeployTokenAtomFetcher = async (request) => {
      const expected = { deviceId: request.entityId, domain: request.domain, jobId: request.jobId };
      if (!canFetchDeviceTokenAtom(expected)) return null;
      return getAtom({
        cache: redis,
        enqueueRenderRequest,
        zctrlId: getLeaderConfig().instanceId,
        domain: request.domain,
        entityId: request.entityId,
        atomKey: request.atomKey,
        valueSchema: deviceTokenAtomValueSchema(deployTokenAtomSchema, expected),
        jobId: request.jobId,
      });
    };
    return new IpxeTemplateRenderer(config, fetcher);
  },
  inject: [RedisService, IPXE_RENDER_REQUEST_ENQUEUER],
};

// Keeps the key helper imported so a rename behind the wire seam breaks compilation here, not at runtime.
void deviceDeployToken;

const redisIpxeUrlLookupProvider: Provider = {
  provide: IPXE_REDIS_IPXE_URL_LOOKUP,
  useFactory: (redis: RedisService): RedisIpxeUrlLookup => {
    return async (deviceId, jobId) => redis.get(deviceIpxeUrl(deviceId), jobId);
  },
  inject: [RedisService],
};

const tokenBearingGuardProvider: Provider = {
  provide: IPXE_TOKEN_BEARING_GUARD,
  useFactory: (
    redis: RedisService,
    records: DeviceRecordService,
    netplan: NetplanAtomService,
  ): TokenBearingGuardPort => {
    const guard = createTokenBearingGuard(redis, records, netplan);
    return async (query, jobId) => (await guard(query, jobId)).serve;
  },
  inject: [RedisService, DeviceRecordService, NetplanAtomService],
};

const chainCallerBindingProvider: Provider = {
  provide: IPXE_CHAIN_CALLER_BINDING,
  useFactory: (
    redis: RedisService,
    records: DeviceRecordService,
    netplan: NetplanAtomService,
    chain: ChainService,
  ): ChainCallerBindingPort =>
    createChainCallerBinding(
      createClientBindingDeps(redis, records, netplan, createOwnAddressCheck()),
      (identifiers, jobId) => chain.resolveByPointerOnly(identifiers, jobId),
    ),
  inject: [RedisService, DeviceRecordService, NetplanAtomService, ChainService],
};

const liveOsOverrideLookupProvider: Provider = {
  provide: IPXE_LIVE_OS_OVERRIDE_LOOKUP,
  useFactory: (redis: RedisService): LiveOsOverrideLookup => enrichLiveOsOverrideLookup(redis, getPlanReader),
  inject: [RedisService],
};

function hostnameFromRecord(record: DeviceRecord): string {
  return `host-${record.id}`;
}

// Failures log + return no params so a broken netplan never blocks boot; DHCP fallback recovers on the next chain hit.
const kernelNetworkBuilderProvider: Provider = {
  provide: IPXE_KERNEL_NETWORK_BUILDER,
  useFactory: (
    zctrlIpResolver: ZctrlIpResolutionService,
    netplanFactory: NetplanKernelParamsFactory,
    netplanAtom: NetplanAtomService,
  ): KernelNetworkBuilder => {
    return async (record, jobId) => {
      try {
        let netplanYaml = record.netplan;
        if (!netplanYaml || !netplanYaml.trim()) {
          netplanYaml = await fetchLiveNetplanForInitrd(netplanAtom, record.id, { jobId });
        }
        if (!netplanYaml || !netplanYaml.trim()) {
          await logDebug(`No valid netplan data for device ${record.id}, using DHCP fallback`, { jobId });
          return NO_KERNEL_NETWORK;
        }

        let zctrlIp = '';
        try {
          const resolved = await zctrlIpResolver.getZctrlIpForDevice(netplanYaml);
          if (resolved && resolved !== '127.0.0.1') {
            zctrlIp = resolved;
            await logDebug(`Using zone controller IP as nameserver: ${zctrlIp}`, { jobId });
          } else {
            await logDebug('No valid zone controller IP available for nameserver', { jobId });
          }
        } catch (exc) {
          await logWarning(
            `Failed to get zone controller IP for nameserver: ${exc instanceof Error ? exc.message : String(exc)}`,
            { jobId },
          );
        }

        const netplanService = netplanFactory(jobId);
        const casperParams = await netplanService.convertNetplanToKernelParams(netplanYaml, {
          hostname: hostnameFromRecord(record),
          zctrlIp,
        });
        await logInfo(
          `Generated ${casperParams.length} Casper network parameters for device ${record.id} with hostname ${hostnameFromRecord(record)}`,
          { jobId },
        );
        if (casperParams.length > 0) return { params: casperParams, mode: 'static' };
        return { params: [], mode: isFallbackDhcpNetplan(netplanYaml) ? 'dhcp-fallback' : 'dhcp' };
      } catch (exc) {
        await logError(
          `Failed to generate Casper network parameters for device ${record.id}: ${exc instanceof Error ? exc.message : String(exc)}`,
          { jobId },
        );
        return NO_KERNEL_NETWORK;
      }
    };
  },
  inject: [ZctrlIpResolutionService, NETPLAN_KERNEL_PARAMS_FACTORY, NetplanAtomService],
};

const inventoryTriggerProvider: Provider = {
  provide: IPXE_INVENTORY_TRIGGER,
  useFactory: (queue: BullmqQueueService): InventoryTrigger => {
    return async (deviceId, jobId) => {
      const { randomUUID } = await import('node:crypto');
      const planId = randomUUID();
      const enqueued = await queue.enqueueSagaJob({
        planId,
        sagaName: 'inventory_collection',
        payload: { device_id: deviceId },
        deviceId,
        zctrlLocal: true,
        jobId: makeJobId(deviceId, 'inventory_collection-ipxe'),
      });
      if (enqueued) {
        await logInfo(`Triggered inventory_collection saga for device ${deviceId} (plan=${planId})`, { jobId });
        return planId;
      }
      await logWarning(`Failed to trigger inventory_collection saga for device ${deviceId} (queue unavailable)`, {
        jobId,
      });
      return null;
    };
  },
  inject: [BullmqQueueService],
};

const inventoryTriggerLogger: InventoryTriggerLogger = {
  warn: (message, meta) => {
    const jobId = typeof meta?.jobId === 'string' ? meta.jobId : '';
    return logWarning(message, { jobId, appClassName: 'ipxe-chain' });
  },
};

const inventoryTriggerLoggerProvider: Provider = {
  provide: IPXE_INVENTORY_TRIGGER_LOGGER,
  useValue: inventoryTriggerLogger,
};

const pendingDeviceAtomFetcherStub: AtomFetcherLike = {
  getAtom: () => {
    throw new Error('IPXE_PENDING_DEVICE_REGISTRAR: atomFetcher.getAtom is not wired on this path');
  },
  readAtom: () => {
    throw new Error('IPXE_PENDING_DEVICE_REGISTRAR: atomFetcher.readAtom is not wired on this path');
  },
};

const pendingDeviceGetLiveNetplanStub: GetLiveNetplanFn = () => {
  throw new Error('IPXE_PENDING_DEVICE_REGISTRAR: getLiveNetplan is not wired on this path');
};

const pendingDeviceRegistrarProvider: Provider = {
  provide: IPXE_PENDING_DEVICE_REGISTRAR,
  useFactory: (redis: RedisService): PendingDeviceRegistrar => {
    return async (jobId, facts): Promise<boolean> => {
      const svc = new DeviceService(jobId, {
        cache: redis,
        atomFetcher: pendingDeviceAtomFetcherStub,
        getLiveNetplan: pendingDeviceGetLiveNetplanStub,
      });
      return svc.registerPendingDevice({ ...facts });
    };
  },
  inject: [RedisService],
};

const chainHitRecorderProvider: Provider = {
  provide: IPXE_CHAIN_HIT_RECORDER,
  useFactory: (redis: RedisService): ChainHitRecorder => {
    return async (jobId, mac, deviceId, handoff): Promise<void> => {
      const normalizedMac = normalizeDiscoveryMac(mac);
      const atMs = Date.now();
      const marker: IpxeChainMarker = { atMs, deviceId, ...(handoff ?? {}) };
      await redis.set(ipxeChainHit(normalizedMac), JSON.stringify(marker), BOOT_MARKER_TTL_S, jobId);
      if (handoff?.kernelIp) {
        const index: LiveKernelIpMarker = { atMs, mac: normalizedMac };
        await redis.set(liveKernelIp(handoff.kernelIp), JSON.stringify(index), BOOT_MARKER_TTL_S, jobId);
      }
    };
  },
  inject: [RedisService],
};

const giveupRecorderProvider: Provider = {
  provide: IPXE_GIVEUP_RECORDER,
  useFactory: (redis: RedisService): GiveupRecorder => {
    return async (jobId, mac, attempts): Promise<void> => {
      const marker: IpxeGiveupMarker = { atMs: Date.now(), attempts };
      await redis.set(ipxeGiveup(normalizeDiscoveryMac(mac)), JSON.stringify(marker), BOOT_MARKER_TTL_S, jobId);
    };
  },
  inject: [RedisService],
};

const deviceRecordCacheProvider: Provider = {
  provide: DEVICE_RECORD_CACHE,
  useExisting: RedisService,
};

const deviceRecordEnqueuerProvider: Provider = {
  provide: DEVICE_RECORD_RENDER_ENQUEUER,
  useExisting: IPXE_RENDER_REQUEST_ENQUEUER,
};

const redisServicePlaceholderProvider: Provider = {
  provide: RedisService,
  useValue: new Proxy(
    {},
    {
      get(_target, prop) {
        throw new Error(
          `RedisService accessed without a real provider: import RedisModule.forRoot(...) at the app root or override RedisService in tests (called: ${String(prop)})`,
        );
      },
    },
  ) as unknown as RedisService,
};

const bullmqQueueFactoryProvider: Provider = {
  provide: BULLMQ_QUEUE_FACTORY,
  useFactory: () => createRealBullmqQueueFactory(),
};

const bullmqQueueServiceProvider: Provider = {
  provide: BullmqQueueService,
  useFactory: (factory: BullmqQueueFactory, zoneCrypto: ZoneCryptoService, planPersister?: PlanPersisterProvider) =>
    new BullmqQueueService(factory, undefined, zoneCrypto, planPersister),
  inject: [BULLMQ_QUEUE_FACTORY, ZoneCryptoService, { token: PLAN_PERSISTER_PROVIDER, optional: true }],
};

@Module({})
export class IpxeModule {
  static forRoot(options: IpxeModuleOptions): DynamicModule {
    if (options.enqueueRenderRequest === undefined && options.enqueueRenderRequestToken === undefined) {
      throw new Error(
        'IpxeModule.forRoot: exactly one of `enqueueRenderRequest` (value) or `enqueueRenderRequestToken` (DI token) must be supplied',
      );
    }

    const renderRequestEnqueuerProvider: Provider =
      options.enqueueRenderRequestToken !== undefined
        ? {
            provide: IPXE_RENDER_REQUEST_ENQUEUER,
            useFactory: (enqueuer: EnqueueRenderRequest) => enqueuer,
            inject: [options.enqueueRenderRequestToken],
          }
        : {
            provide: IPXE_RENDER_REQUEST_ENQUEUER,
            useValue: options.enqueueRenderRequest as EnqueueRenderRequest,
          };

    const providers: Provider[] = [
      ...(options.enqueueRenderRequestToken !== undefined ? [] : [redisServicePlaceholderProvider]),
      bullmqQueueFactoryProvider,
      bullmqQueueServiceProvider,
      renderRequestEnqueuerProvider,
      deviceRecordCacheProvider,
      deviceRecordEnqueuerProvider,
      DeviceRecordService,
      ipxeRendererProvider,
      redisIpxeUrlLookupProvider,
      liveOsOverrideLookupProvider,
      tokenBearingGuardProvider,
      chainCallerBindingProvider,
      kernelNetworkBuilderProvider,
      inventoryTriggerProvider,
      inventoryTriggerLoggerProvider,
      pendingDeviceRegistrarProvider,
      chainHitRecorderProvider,
      giveupRecorderProvider,
      ChainRateLimitService,
      ChainService,
    ];

    const exports: DynamicModule['exports'] =
      options.enqueueRenderRequestToken !== undefined ? [ChainService] : [ChainService, RedisService];

    return {
      module: IpxeModule,
      imports: [ZoneCryptoModule],
      controllers: [IpxeController],
      providers,
      exports,
    };
  }
}
