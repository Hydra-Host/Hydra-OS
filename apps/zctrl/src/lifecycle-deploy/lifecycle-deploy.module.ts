import { Module } from '@nestjs/common';

import { ConnectionRegistry, Dispatcher } from '@repo/agent-channel-server';
import { ContextLogger } from '../logger/logger.service.js';
import {
  SagaBootGuard,
  describeResultTrustMode,
  registrySessionBootReader,
  resolveResultTrustMode,
} from '../saga-framework/saga-boot.js';

import { diskLayoutsForAgent } from './deploy-orchestration.service.js';
import {
  EFI_BOOT_DISPATCH,
  EFI_BOOT_SERVICE_FACTORY,
  EfiBootServiceFactory,
  type EfiBootDispatchFn,
} from './efi-boot.service.js';
import { WaitForAgentSessionStep } from './steps/wait-for-agent-session.step.js';
import { WipeDisksStep } from './steps/wipe-disks.step.js';

const efiBootDispatchProvider = {
  provide: EFI_BOOT_DISPATCH,
  useFactory:
    (dispatcher: Dispatcher): EfiBootDispatchFn =>
    (deviceId, operation, input, options) =>
      dispatcher.dispatchTyped(deviceId, operation, input, {
        jobId: options?.jobId ?? null,
        timeoutS: options?.timeoutS ?? null,
        signal: options?.signal,
        workId: options?.workId,
      }),
  inject: [Dispatcher],
};

const diskLayoutNormalizer = {
  diskLayoutsForAgent: (layouts: unknown) => diskLayoutsForAgent(layouts as readonly Record<string, unknown>[]),
};

@Module({
  providers: [
    efiBootDispatchProvider,
    EfiBootServiceFactory,
    { provide: EFI_BOOT_SERVICE_FACTORY, useExisting: EfiBootServiceFactory },
    {
      provide: WaitForAgentSessionStep,
      useFactory: (registry: ConnectionRegistry, logger: ContextLogger) =>
        new WaitForAgentSessionStep(registry, logger, {
          now: () => Number(process.hrtime.bigint()) / 1e9,
        }),
      inject: [ConnectionRegistry, ContextLogger],
    },
    {
      provide: WipeDisksStep,
      useFactory: (
        dispatcher: Dispatcher,
        efiBootFactory: EfiBootServiceFactory,
        logger: ContextLogger,
        registry: ConnectionRegistry,
      ) => {
        const trust = describeResultTrustMode();
        void logger.info(trust.info);
        if (trust.warning !== null) void logger.warning(trust.warning);
        return new WipeDisksStep(
          dispatcher,
          diskLayoutNormalizer,
          efiBootFactory,
          { environment: process.env.BROKKR_ENVIRONMENT ?? process.env.ENVIRONMENT ?? 'prod' },
          logger,
          new SagaBootGuard(registrySessionBootReader(registry), resolveResultTrustMode(), logger),
        );
      },
      inject: [Dispatcher, EFI_BOOT_SERVICE_FACTORY, ContextLogger, ConnectionRegistry],
    },
  ],
  exports: [EfiBootServiceFactory, EFI_BOOT_SERVICE_FACTORY, WaitForAgentSessionStep, WipeDisksStep],
})
export class LifecycleDeployModule {}
