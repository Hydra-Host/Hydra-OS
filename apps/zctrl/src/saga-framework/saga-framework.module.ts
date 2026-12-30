import { DynamicModule, Logger, Module, Provider, type Type } from '@nestjs/common';

import type { AtRestEncryptor } from '@repo/crypto';
import { NotificationsService, ResultsQueueProducer, SagaLoggerLike } from './notifications.service';
import { setPlanManager } from './plan-manager-holder';
import { PlanManagerConfig, PlanManagerService, RedisLike } from './plan-manager.service';
import { SagaRunnerService } from './saga-runner.service';

export interface SagaFrameworkModuleOptions {
  planManagerConfig: PlanManagerConfig;
  redis?: RedisLike;
  redisToken?: Type<unknown> | symbol | string;
  resultsQueueProducer?: ResultsQueueProducer | null;
  resultsQueueProducerToken?: Type<unknown> | symbol | string;
  logger?: SagaLoggerLike;
  encryptor?: AtRestEncryptor;
}

function nestSagaLogger(context: string): SagaLoggerLike {
  const nest = new Logger(context);
  return {
    info: (message: string) => nest.log(message),
    warn: (message: string) => nest.warn(message),
    error: (message: string) => nest.error(message),
  };
}

@Module({})
export class SagaFrameworkModule {
  static forRoot(options: SagaFrameworkModuleOptions): DynamicModule {
    const planManagerProvider = buildPlanManagerProvider(options);
    const notificationsLogger = options.logger ?? nestSagaLogger(NotificationsService.name);
    const notificationsProvider: Provider =
      options.resultsQueueProducerToken !== undefined
        ? {
            provide: NotificationsService,
            useFactory: (producer: ResultsQueueProducer) => new NotificationsService(producer, notificationsLogger),
            inject: [options.resultsQueueProducerToken],
          }
        : {
            provide: NotificationsService,
            useFactory: () => new NotificationsService(options.resultsQueueProducer ?? null, notificationsLogger),
          };
    const sagaRunnerProvider: Provider = {
      provide: SagaRunnerService,
      useFactory: (planManager: PlanManagerService, notifications: NotificationsService) =>
        new SagaRunnerService(planManager, notifications, options.logger ?? nestSagaLogger(SagaRunnerService.name)),
      inject: [PlanManagerService, NotificationsService],
    };
    return {
      module: SagaFrameworkModule,
      providers: [planManagerProvider, notificationsProvider, sagaRunnerProvider],
      exports: [PlanManagerService, NotificationsService, SagaRunnerService],
    };
  }
}

function buildPlanManagerProvider(options: SagaFrameworkModuleOptions): Provider {
  const logger = options.logger ?? nestSagaLogger(PlanManagerService.name);
  if (options.redisToken !== undefined) {
    return {
      provide: PlanManagerService,
      useFactory: (redis: RedisLike) => {
        const service = new PlanManagerService(options.planManagerConfig, redis, logger, options.encryptor);
        setPlanManager(service);
        return service;
      },
      inject: [options.redisToken],
    };
  }
  const redis = options.redis;
  if (redis === undefined) {
    throw new Error(
      'SagaFrameworkModule.forRoot requires `redis` or `redisToken`: PlanManagerService cannot run without Redis (silent in-memory degrade loses plans on restart)',
    );
  }
  return {
    provide: PlanManagerService,
    useFactory: () => {
      const service = new PlanManagerService(options.planManagerConfig, redis, logger, options.encryptor);
      setPlanManager(service);
      return service;
    },
  };
}
