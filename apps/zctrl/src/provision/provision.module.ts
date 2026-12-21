import { Module, type OnModuleInit } from '@nestjs/common';

import { ConnectionRegistry, Dispatcher } from '@repo/agent-channel-server';

import { BootWatchModule } from '../boot-watch/boot-watch.module';
import { WaitForDhcpOfferStep } from '../boot-watch/steps/wait-for-dhcp-offer.step';
import { WaitForIpxeChainStep } from '../boot-watch/steps/wait-for-ipxe-chain.step';
import { CollectionModule } from '../collection/collection.module';
import { WaitForHydraOsLiveStep } from '../collection/steps/wait-for-hydraos-live.step';
import { RedisService } from '../common/redis/redis.service';
import { readAtom as readAtomFromCache } from '../device-record/atom/atom-fetcher.js';
import { createDeviceService } from '../devices/device.service.js';
import { HydraOsLiveModule } from '../hydraos-live/hydraos-live.module';
import { HydraOsLiveCheckStep } from '../hydraos-live/steps/hydraos-live-check.step';
import { createDeployOrchestrationService } from '../lifecycle-deploy/deploy-orchestration.service.js';
import { LifecycleDeployModule } from '../lifecycle-deploy/lifecycle-deploy.module.js';
import { WaitForAgentSessionStep } from '../lifecycle-deploy/steps/wait-for-agent-session.step';
import { WipeDisksStep } from '../lifecycle-deploy/steps/wipe-disks.step';
import { ContextLogger } from '../logger/logger.service';
import { OobModule } from '../oob/oob.module';
import { DisableOsBootStep } from '../oob/redfish/steps/disable-os-boot.step';
import { TeeConfigStep } from '../oob/redfish/steps/tee-config.step';
import { EnsureSolEnabledStep } from '../oob/sol/steps/ensure-sol-enabled.step';
import { SolActivationStep } from '../oob/sol/steps/sol-activation.step';
import { PcPowerOffStep } from '../oob/steps/pc-power-off.step';
import { PcPowerOnStep } from '../oob/steps/pc-power-on.step';
import { PcSetBootDeviceStep } from '../oob/steps/pc-set-boot-device.step';
import { PcVerifyBootDeviceStep } from '../oob/steps/pc-verify-boot-device.step';
import { PcVerifyPowerOffStep } from '../oob/steps/pc-verify-power-off.step';
import { PcVerifyPowerOnStep } from '../oob/steps/pc-verify-power-on.step';
import { SagaBootGuard, registrySessionBootReader, resolveResultTrustMode } from '../saga-framework/saga-boot';
import { registerSagaDef } from '../saga-framework/saga-registry';
import { ATOM_FETCHER, NetplanAtomService, type AtomFetcher } from '../zctrl-network/netplan-atom.service';

import { buildProvisionSaga } from './provision.workflow';
import { ArmCustomIpxeBootStep } from './steps/arm-custom-ipxe-boot.step';
import { DeployOsStep } from './steps/deploy-os.step';
import { DisarmCustomIpxeBootStep } from './steps/disarm-custom-ipxe-boot.step';
import { PrepareStorageStep } from './steps/prepare-storage.step';
import { ProvisionCompleteStep } from './steps/provision-complete.step';
import { ResolveDeployTargetStep } from './steps/resolve-deploy-target.step';

function buildDeployFactory(
  dispatcher: Dispatcher,
  redis: RedisService,
  atomFetcher: AtomFetcher,
  netplanAtom: NetplanAtomService,
): {
  create: (
    jobId: string,
    options?: { signal?: AbortSignal; workId?: string },
  ) => Promise<ReturnType<typeof createDeployOrchestrationService> extends Promise<infer T> ? T : never>;
} {
  const atomFetcherLike = {
    getAtom: atomFetcher.getAtom.bind(atomFetcher),
    readAtom: <T>(key: string, valueSchema: Parameters<typeof readAtomFromCache<T>>[2], jobId?: string) =>
      readAtomFromCache(redis, key, valueSchema, { jobId }),
  };
  return {
    create: async (jobId: string, sagaOptions?: { signal?: AbortSignal; workId?: string }) => {
      let dispatchIndex = 0;
      const deviceService = await createDeviceService(jobId, {
        cache: redis,
        atomFetcher: atomFetcherLike,
        getLiveNetplan: (id, netplanJobId) => netplanAtom.getLiveNetplan(id, { jobId: netplanJobId }),
      });
      return createDeployOrchestrationService(jobId, {
        normalizeNetplanYaml: (netplanYaml) => deviceService.normalizeNetplanYaml(netplanYaml),
        dispatch: (deviceId, operation, input, options) =>
          dispatcher.dispatchTyped(deviceId, operation, input, {
            jobId: options?.jobId ?? null,
            timeoutS: options?.timeoutS ?? null,
            signal: sagaOptions?.signal,
            workId: sagaOptions?.workId === undefined ? undefined : `${sagaOptions.workId}:${dispatchIndex++}`,
          }),
      });
    },
  };
}

@Module({
  imports: [OobModule, HydraOsLiveModule, CollectionModule, LifecycleDeployModule, BootWatchModule],
  providers: [
    {
      provide: ArmCustomIpxeBootStep,
      useFactory: (redis: RedisService) => new ArmCustomIpxeBootStep(redis),
      inject: [RedisService],
    },
    {
      provide: DisarmCustomIpxeBootStep,
      useFactory: (redis: RedisService) => new DisarmCustomIpxeBootStep(redis),
      inject: [RedisService],
    },
    {
      provide: DeployOsStep,
      useFactory: (
        dispatcher: Dispatcher,
        redis: RedisService,
        atomFetcher: AtomFetcher,
        netplanAtom: NetplanAtomService,
        logger: ContextLogger,
        registry: ConnectionRegistry,
      ) =>
        new DeployOsStep(
          buildDeployFactory(dispatcher, redis, atomFetcher, netplanAtom),
          logger,
          new SagaBootGuard(registrySessionBootReader(registry), resolveResultTrustMode(), logger),
        ),
      inject: [Dispatcher, RedisService, ATOM_FETCHER, NetplanAtomService, ContextLogger, ConnectionRegistry],
    },
    {
      provide: PrepareStorageStep,
      useFactory: (
        dispatcher: Dispatcher,
        redis: RedisService,
        atomFetcher: AtomFetcher,
        netplanAtom: NetplanAtomService,
      ) => new PrepareStorageStep(buildDeployFactory(dispatcher, redis, atomFetcher, netplanAtom)),
      inject: [Dispatcher, RedisService, ATOM_FETCHER, NetplanAtomService],
    },
    {
      provide: ProvisionCompleteStep,
      useFactory: (logger: ContextLogger) => new ProvisionCompleteStep(logger),
      inject: [ContextLogger],
    },
    {
      provide: ResolveDeployTargetStep,
      useFactory: (
        dispatcher: Dispatcher,
        redis: RedisService,
        atomFetcher: AtomFetcher,
        netplanAtom: NetplanAtomService,
        logger: ContextLogger,
      ) => new ResolveDeployTargetStep(buildDeployFactory(dispatcher, redis, atomFetcher, netplanAtom), logger),
      inject: [Dispatcher, RedisService, ATOM_FETCHER, NetplanAtomService, ContextLogger],
    },
  ],
  exports: [
    ArmCustomIpxeBootStep,
    DisarmCustomIpxeBootStep,
    DeployOsStep,
    PrepareStorageStep,
    ProvisionCompleteStep,
    ResolveDeployTargetStep,
  ],
})
export class ProvisionModule implements OnModuleInit {
  constructor(
    private readonly hydraOsLiveCheck: HydraOsLiveCheckStep,
    private readonly pcPowerOff: PcPowerOffStep,
    private readonly pcVerifyPowerOff: PcVerifyPowerOffStep,
    private readonly pcSetBootDevice: PcSetBootDeviceStep,
    private readonly pcVerifyBootDevice: PcVerifyBootDeviceStep,
    private readonly pcPowerOn: PcPowerOnStep,
    private readonly pcVerifyPowerOn: PcVerifyPowerOnStep,
    private readonly waitForDhcpOffer: WaitForDhcpOfferStep,
    private readonly waitForIpxeChain: WaitForIpxeChainStep,
    private readonly waitForHydraOsLive: WaitForHydraOsLiveStep,
    private readonly disableOsBoot: DisableOsBootStep,
    private readonly teeConfig: TeeConfigStep,
    private readonly waitForAgentSession: WaitForAgentSessionStep,
    private readonly resolveDeployTarget: ResolveDeployTargetStep,
    private readonly wipeDisks: WipeDisksStep,
    private readonly prepareStorage: PrepareStorageStep,
    private readonly deployOs: DeployOsStep,
    private readonly armCustomIpxeBoot: ArmCustomIpxeBootStep,
    private readonly disarmCustomIpxeBoot: DisarmCustomIpxeBootStep,
    private readonly ensureSolEnabled: EnsureSolEnabledStep,
    private readonly solActivation: SolActivationStep,
    private readonly provisionComplete: ProvisionCompleteStep,
  ) {}

  onModuleInit(): void {
    registerSagaDef(
      buildProvisionSaga({
        disarmCustomIpxeBoot: this.disarmCustomIpxeBoot,
        hydraOsLiveCheck: this.hydraOsLiveCheck,
        pcPowerOff: this.pcPowerOff,
        pcVerifyPowerOff: this.pcVerifyPowerOff,
        pcSetBootDevice: this.pcSetBootDevice,
        pcVerifyBootDevice: this.pcVerifyBootDevice,
        pcPowerOn: this.pcPowerOn,
        pcVerifyPowerOn: this.pcVerifyPowerOn,
        waitForDhcpOffer: this.waitForDhcpOffer,
        waitForIpxeChain: this.waitForIpxeChain,
        waitForHydraOsLive: this.waitForHydraOsLive,
        disableOsBoot: this.disableOsBoot,
        teeConfig: this.teeConfig,
        waitForAgentSession: this.waitForAgentSession,
        resolveDeployTarget: this.resolveDeployTarget,
        wipeDisks: this.wipeDisks,
        prepareStorage: this.prepareStorage,
        deployOs: this.deployOs,
        armCustomIpxeBoot: this.armCustomIpxeBoot,
        ensureSolEnabled: this.ensureSolEnabled,
        solActivation: this.solActivation,
        provisionComplete: this.provisionComplete,
      }),
    );
  }
}
