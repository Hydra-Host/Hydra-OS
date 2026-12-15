// Proves the credential holders are bound before any onApplicationBootstrap hook, whatever the module distance.
// Covers the real BmcCacheBinder in both distance orders and both real AppModule binders.
import { Global, Inject, Injectable, Module, type OnApplicationBootstrap, type Type } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { isRecord } from '@repo/utils';
import { afterEach, describe, expect, it } from 'vitest';

import { AppModule } from '../app.module.js';
import { RedisService } from '../common/redis/redis.service.js';
import { BmcCacheBinder } from '../composition/bmc-cache-binder.js';
import {
  BmcCacheNotBoundError,
  getBmcCacheOrThrow,
  resetBmcCacheForTests,
  setBmcCache,
} from '../composition/bmc-cache-holder.js';
import { buildDeviceCredentialResolverFactory } from '../composition/device-cred-resolver-factory.js';
import {
  getDeviceSecretSourceOrThrow,
  resetDeviceSecretSourceForTests,
} from '../composition/device-secret-source-holder.js';
import { getTelegrafCacheOrThrow, resetTelegrafCacheForTests } from '../composition/telegraf-cache-holder.js';
import {
  configureDeviceCredentialResolver,
  getDeviceCredentialResolver,
  resetDeviceCredentialResolverForTests,
} from '../monitoring/common/device-credential-resolver.service.js';
import { ATOM_FETCHER } from '../zctrl-network/netplan-atom.service.js';

import { withEnv } from './env-guard.js';

const fakeRedis = { hgetall: async () => ({}), get: async () => null };
const observed: unknown[] = [];

@Injectable()
class CredentialConsumer implements OnApplicationBootstrap {
  onApplicationBootstrap(): void {
    try {
      observed.push(getDeviceCredentialResolver());
    } catch (error) {
      observed.push(error);
    }
  }
}

@Injectable()
class BootstrapPhaseBinder implements OnApplicationBootstrap {
  constructor(@Inject(RedisService) private readonly redis: RedisService) {}

  onApplicationBootstrap(): void {
    setBmcCache(this.redis);
  }
}

function binderModule(binder: Type): Type {
  @Module({ providers: [{ provide: RedisService, useValue: fakeRedis }, binder] })
  class BinderModule {}
  return BinderModule;
}

@Module({ providers: [CredentialConsumer] })
class ConsumerModule {}

function nested(child: Type): Type {
  @Module({ imports: [child] })
  class Middle {}
  return Middle;
}

async function firstObservation(binder: Type, consumerDeeper: boolean): Promise<unknown> {
  observed.length = 0;
  const binderMod = binderModule(binder);
  const imports = consumerDeeper ? [binderMod, nested(ConsumerModule)] : [ConsumerModule, nested(binderMod)];
  const moduleRef = await Test.createTestingModule({ imports }).compile();
  try {
    await moduleRef.init();
  } finally {
    await moduleRef.close();
  }
  return observed[0];
}

function configureProductionBuilder(): void {
  resetDeviceCredentialResolverForTests();
  configureDeviceCredentialResolver(
    buildDeviceCredentialResolverFactory({
      cacheFactory: getBmcCacheOrThrow,
      env: { BRIDGE_ORCHESTRATOR_ENABLED: 'true' },
    }),
  );
}

describe('credential holders are bound before the bootstrap phase', () => {
  afterEach(() => {
    resetBmcCacheForTests();
    resetTelegrafCacheForTests();
    resetDeviceCredentialResolverForTests();
  });

  it.each([true, false])(
    'BmcCacheBinder binds before a bootstrap-phase consumer (consumer deeper: %s)',
    async (consumerDeeper) => {
      configureProductionBuilder();
      expect(await firstObservation(BmcCacheBinder, consumerDeeper)).not.toBeInstanceOf(Error);
      expect(getBmcCacheOrThrow()).toBe(fakeRedis);
    },
  );

  it('a bootstrap-phase binder fails when the consumer module is deeper', async () => {
    configureProductionBuilder();
    expect(await firstObservation(BootstrapPhaseBinder, true)).toBeInstanceOf(BmcCacheNotBoundError);
    resetBmcCacheForTests();
    configureProductionBuilder();
    expect(await firstObservation(BootstrapPhaseBinder, false)).not.toBeInstanceOf(Error);
  });
});

describe('AppModule credential binders', () => {
  withEnv('BRIDGE_ORCHESTRATOR_ENABLED', 'true');

  afterEach(() => {
    resetBmcCacheForTests();
    resetTelegrafCacheForTests();
    resetDeviceSecretSourceForTests();
  });

  it('bind in the init phase, not the bootstrap phase', async () => {
    @Global()
    @Module({
      providers: [{ provide: ATOM_FETCHER, useValue: { getAtom: async () => null } }],
      exports: [ATOM_FETCHER],
    })
    class AtomFetcherTestModule {}
    const moduleRef = await Test.createTestingModule({
      imports: [AtomFetcherTestModule, await AppModule.withPluginBackends()],
    }).compile();
    try {
      const binders = [...moduleRef.get(ModulesContainer).values()]
        .flatMap((module) => [...module.providers.values()])
        .filter((wrapper) => ['BmcCacheBinder', 'DeviceSecretSourceBinder'].includes(wrapper.metatype?.name ?? ''));
      expect(binders.map((wrapper) => wrapper.metatype?.name).sort()).toEqual([
        'BmcCacheBinder',
        'DeviceSecretSourceBinder',
      ]);
      for (const wrapper of binders) {
        const instance: unknown = wrapper.instance;
        expect(isRecord(instance)).toBe(true);
        if (!isRecord(instance)) continue;
        expect(instance.onApplicationBootstrap).toBeUndefined();
        const init = instance.onModuleInit;
        expect(typeof init).toBe('function');
        if (typeof init === 'function') init.call(instance);
      }
      expect(getBmcCacheOrThrow()).toBeDefined();
      expect(getTelegrafCacheOrThrow()).toBeDefined();
      expect(getDeviceSecretSourceOrThrow()).toBeDefined();
    } finally {
      await moduleRef.close();
    }
  });
});
