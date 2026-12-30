import { Module } from '@nestjs/common';

import { ConnectionRegistry, Dispatcher } from '@repo/agent-channel-server';

import { RedisService } from '../common/redis/redis.service';
import { ContextLogger } from '../logger/logger.service';
import { getPlanReader } from '../saga-framework/plan-manager-holder';
import { registrySessionBootReader, resolveResultTrustMode } from '../saga-framework/saga-boot';

import { AgentUnitRenderStartupService } from './agent-unit-render-startup.service';
import {
  HYDRAOS_LIVE_READINESS_LOGGER,
  HydraOsLiveReadinessServiceFactory,
  type HydraOsLiveReadinessLogger,
} from './hydraos-live-readiness.service';
import { HydraOsLiveServiceFactory } from './hydraos-live.service';
import { LiveCauseDiagnosticFactory } from './live-cause.diagnostic';
import { HydraOsLiveCheckStep } from './steps/hydraos-live-check.step';

const READINESS_APP_CLASS_NAME = 'brokkr-live-readiness';

function buildReadinessLogger(contextLogger: ContextLogger): HydraOsLiveReadinessLogger {
  return {
    info: (message, ctx) => contextLogger.info(message, { ...ctx, appClassName: READINESS_APP_CLASS_NAME }),
    error: (message, ctx) => contextLogger.error(message, { ...ctx, appClassName: READINESS_APP_CLASS_NAME }),
  };
}

@Module({
  providers: [
    {
      provide: AgentUnitRenderStartupService,
      useFactory: () => new AgentUnitRenderStartupService(),
    },
    {
      provide: HYDRAOS_LIVE_READINESS_LOGGER,
      useFactory: (contextLogger: ContextLogger) => buildReadinessLogger(contextLogger),
      inject: [ContextLogger],
    },
    HydraOsLiveReadinessServiceFactory,
    HydraOsLiveServiceFactory,
    {
      // redis is optional so the module compiles without RedisModule; the diagnostic then names the missing store
      provide: LiveCauseDiagnosticFactory,
      useFactory: (redis?: RedisService) => new LiveCauseDiagnosticFactory(redis ?? null, getPlanReader),
      inject: [{ token: RedisService, optional: true }],
    },
    {
      provide: HydraOsLiveCheckStep,
      useFactory: (
        factory: HydraOsLiveServiceFactory,
        logger: ContextLogger,
        registry: ConnectionRegistry,
        dispatcher: Dispatcher,
      ) =>
        new HydraOsLiveCheckStep(
          factory,
          logger,
          registrySessionBootReader(registry),
          resolveResultTrustMode(),
          dispatcher,
        ),
      inject: [HydraOsLiveServiceFactory, ContextLogger, ConnectionRegistry, Dispatcher],
    },
  ],
  exports: [
    AgentUnitRenderStartupService,
    HydraOsLiveReadinessServiceFactory,
    HydraOsLiveServiceFactory,
    LiveCauseDiagnosticFactory,
    HydraOsLiveCheckStep,
  ],
})
export class HydraOsLiveModule {}
