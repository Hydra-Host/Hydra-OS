import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ContextLogger } from '../../logger/logger.service';
import { OwnedDevicesResolverService } from '../../monitoring/telegraf/owned-devices-resolver.service';
import { TelegrafRuntimeService } from '../../monitoring/telegraf/telegraf-runtime.service';
import {
  TELEGRAF_PARTITIONER,
  TELEGRAF_ZCTRL_PARTITIONER,
  TelegrafModule,
} from '../../monitoring/telegraf/telegraf.module';
import { buildTelegrafFactory, type TelegrafCache } from '../telegraf-factory';
import { resetTelegrafFactoryForTests } from '../telegraf-singleton';

@Global()
@Module({
  providers: [{ provide: ContextLogger, useValue: new ContextLogger() }],
  exports: [ContextLogger],
})
class LoggerStubModule {}

class EmptyCache implements TelegrafCache {
  async secretHget(): Promise<string | null> {
    return null;
  }
  async get(): Promise<string | null> {
    return null;
  }
  async set(): Promise<unknown> {
    return 'OK';
  }
  async scan(): Promise<string[]> {
    return [];
  }
}

describe('telegraf factory composition', () => {
  let tmpDir: string;

  beforeEach(() => {
    resetTelegrafFactoryForTests();
    tmpDir = mkdtempSync(join(tmpdir(), 'telegraf-factory-'));
  });

  afterEach(() => {
    resetTelegrafFactoryForTests();
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch (error) {
      void error;
    }
  });

  it('builds TelegrafModuleOptions that TelegrafModule.forRoot resolves end-to-end', async () => {
    const env = { TELEGRAF_OWNED_CONF_PATH: join(tmpDir, 'owned.conf') };
    const handle = buildTelegrafFactory({
      cacheProvider: () => new EmptyCache(),
      env,
    });

    const moduleRef = await Test.createTestingModule({
      imports: [LoggerStubModule, TelegrafModule.forRoot(handle.moduleOptions)],
    }).compile();
    try {
      const runtime = moduleRef.get(TelegrafRuntimeService);
      expect(runtime).toBeInstanceOf(TelegrafRuntimeService);
    } finally {
      await moduleRef.close();
    }
  });

  it('hands the runtime and the resolver the one partitioner that the leader registry drives', async () => {
    const getRegisteredInstances = vi.fn(async () => [{ instance_id: 'zctrl-a' }]);
    const handle = buildTelegrafFactory({
      cacheProvider: () => new EmptyCache(),
      leaderServiceProvider: () => ({ instanceId: 'zctrl-a', maintenanceIds: new Set<string>(), getRegisteredInstances }),
      env: { TELEGRAF_OWNED_CONF_PATH: join(tmpDir, 'owned.conf') },
    });
    const { partitioner } = handle.moduleOptions;

    const moduleRef = await Test.createTestingModule({
      imports: [LoggerStubModule, TelegrafModule.forRoot(handle.moduleOptions)],
    }).compile();
    vi.useFakeTimers();
    try {
      expect(moduleRef.get(TELEGRAF_PARTITIONER)).toBe(partitioner);
      expect(moduleRef.get(TELEGRAF_ZCTRL_PARTITIONER)).toBe(partitioner);
      expect(moduleRef.get(OwnedDevicesResolverService)).toBeInstanceOf(OwnedDevicesResolverService);
      expect(partitioner.owns('srv-1')).toBe(false);

      await moduleRef.get(TelegrafRuntimeService).onApplicationBootstrap();
      await vi.advanceTimersByTimeAsync(0);

      expect(getRegisteredInstances).toHaveBeenCalledTimes(1);
      expect(partitioner.owns('srv-1')).toBe(true);
    } finally {
      const closing = moduleRef.close();
      await vi.advanceTimersByTimeAsync(10_000);
      await closing;
      vi.useRealTimers();
    }
  });

  it('reports telegrafEnabled from TELEGRAF_ENABLED', () => {
    const enabled = buildTelegrafFactory({
      cacheProvider: () => new EmptyCache(),
      env: { TELEGRAF_ENABLED: 'true', TELEGRAF_OWNED_CONF_PATH: join(tmpDir, 'owned.conf') },
    });
    expect(enabled.telegrafEnabled).toBe(true);

    const disabled = buildTelegrafFactory({
      cacheProvider: () => new EmptyCache(),
      env: { TELEGRAF_OWNED_CONF_PATH: join(tmpDir, 'owned.conf') },
    });
    expect(disabled.telegrafEnabled).toBe(false);
  });
});

describe('telegraf factory bmc credentials lookup', () => {
  it('lets a failed secret read reach the resolver instead of reading as a server with no credentials', async () => {
    const handle = buildTelegrafFactory({
      cacheProvider: () => new EmptyCache(),
      secretSourceProvider: () => ({
        getBmcSecret: vi.fn(async () => {
          throw new Error('redis connection reset');
        }),
        getSnmpV3Secret: vi.fn(),
        getSnmpV2cCommunity: vi.fn(),
        getZoneSnmpDefault: vi.fn(),
      }),
      env: { TELEGRAF_OWNED_CONF_PATH: join(tmpdir(), 'owned.conf') },
    });

    await expect(handle.moduleOptions.credsLookup.get('srv-1')).rejects.toThrow('redis connection reset');
  });
});

describe('telegraf factory snmp credentials lookup', () => {
  const getSnmpV3Secret = vi.fn();
  const getSnmpV2cCommunity = vi.fn();
  const V3 = { user: 'brokkr', authProtocol: 'SHA256' as const, authPass: 'auth-pass' };

  function lookup(deviceId: string) {
    const handle = buildTelegrafFactory({
      cacheProvider: () => new EmptyCache(),
      secretSourceProvider: () => ({
        getBmcSecret: vi.fn(),
        getSnmpV3Secret,
        getSnmpV2cCommunity,
        getZoneSnmpDefault: vi.fn(async () => null),
      }),
      env: { TELEGRAF_OWNED_CONF_PATH: join(tmpdir(), 'owned.conf') },
    });
    return handle.moduleOptions.snmpCreds?.get(deviceId, null);
  }

  beforeEach(() => {
    getSnmpV3Secret.mockReset().mockResolvedValue(null);
    getSnmpV2cCommunity.mockReset().mockResolvedValue(null);
  });

  it('prefers a v3 secret over a v2c community the hub has not deleted yet', async () => {
    getSnmpV3Secret.mockResolvedValue(V3);
    getSnmpV2cCommunity.mockResolvedValue('stale-comm');

    await expect(lookup('sw-1')).resolves.toEqual({ version: '3', v3: V3 });
    expect(getSnmpV2cCommunity).not.toHaveBeenCalled();
  });

  it('falls back to the v2c community when the device has no v3 secret', async () => {
    getSnmpV2cCommunity.mockResolvedValue('loc-comm');

    await expect(lookup('sw-1')).resolves.toEqual({ version: '2c', community: 'loc-comm' });
  });

  it('reports no credentials when the device has neither secret', async () => {
    await expect(lookup('sw-1')).resolves.toBeNull();
  });

  it('bounds each secret lookup to seconds and asks for a throw on a missed deadline, so a slow hub is not read as no credentials', async () => {
    await lookup('sw-1');

    const options = { jobId: expect.any(String), timeoutS: 10, onUnanswered: 'throw' };
    expect(getSnmpV3Secret).toHaveBeenCalledWith('sw-1', options);
    expect(getSnmpV2cCommunity).toHaveBeenCalledWith('sw-1', options);
  });

  it('lets a failed v3 read reach the resolver, which retries it, instead of downgrading to v2c', async () => {
    getSnmpV3Secret.mockRejectedValue(new Error('open failed'));
    getSnmpV2cCommunity.mockResolvedValue('loc-comm');

    await expect(lookup('sw-1')).rejects.toThrow('open failed');
    expect(getSnmpV2cCommunity).not.toHaveBeenCalled();
  });
});
