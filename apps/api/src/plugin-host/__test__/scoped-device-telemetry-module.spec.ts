// proves the per-plugin device telemetry module hands out the hub sync on the db:full capability alone and a
// throwing stand-in otherwise, with a stub sync.
import { PLUGIN_DEVICE_TELEMETRY, type PluginDeviceTelemetry } from '@hydrahost/plugin-sdk';
import { Global, Inject, Injectable, Module, type DynamicModule, type Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@hydrahost/plugins-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hydrahost/plugins-config')>();
  const capabilities = new Map([
    ['granted', { gates: [], csp: {}, dataAccess: true }],
    ['denied', { gates: [], csp: {}, dataAccess: false }],
  ]);
  return { ...actual, pluginCapabilities: capabilities };
});

const markDirty = vi.fn();
const markManufacturerDirty = vi.fn();
const markModelDirty = vi.fn();
const deleteModel = vi.fn(async <T>(_id: string, remove: () => Promise<T>) => remove());

@Global()
@Module({
  providers: [
    {
      provide: DeviceTelemetrySync,
      useValue: {
        markDirty,
        markManufacturerDirty,
        markModelDirty,
        deleteModel,
      },
    },
  ],
  exports: [DeviceTelemetrySync],
})
class HostStubModule {}

@Injectable()
class PluginProbe {
  constructor(@Inject(PLUGIN_DEVICE_TELEMETRY) readonly telemetry: PluginDeviceTelemetry) {}
}

describe('AppModule.scopedDeviceTelemetryModule', () => {
  const savedEnv = { ...process.env };
  let scopedModule: (pluginId: string) => DynamicModule;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL ??= 'postgresql://stub:stub@localhost:5432/stub';
    process.env.REDIS_URL = 'redis://localhost:6379';
    for (const k of ['BASE_URL', 'S3_ENDPOINT_URL']) process.env[k] ??= 'http://localhost';
    for (const k of ['HH_ENV', 'HYDRAOS_HUB_PRIVATE_KEY', 'S3_ACCESS_KEY_ID', 'S3_BUCKET', 'S3_SECRET_ACCESS_KEY']) {
      process.env[k] ??= 'stub';
    }
    for (const k of ['BETTER_AUTH_SECRET', 'DEVICE_TOKEN_PEPPER']) process.env[k] ??= 'stub';
    const { AppModule } = await import('../../app.module');
    scopedModule = AppModule['scopedDeviceTelemetryModule'];
  }, 60_000);

  afterAll(() => {
    process.env = savedEnv;
  });

  async function probe(pluginId: string) {
    @Module({ imports: [scopedModule(pluginId)], providers: [PluginProbe] })
    class PluginModule {}
    const plugin: Type<unknown> = PluginModule;
    const moduleRef = await Test.createTestingModule({
      imports: [HostStubModule, plugin],
    }).compile();
    await moduleRef.init();
    const instance = moduleRef.get(PluginProbe, { strict: false });
    await moduleRef.close();
    return instance;
  }

  it('marks a manufacturer dirty on the hub sync for a plugin with db:full', async () => {
    const instance = await probe('granted');

    await instance.telemetry.markManufacturerDirty('man-1');

    expect(markManufacturerDirty).toHaveBeenCalledWith('man-1');
  });

  it('marks devices dirty on the hub sync for a plugin with db:full', async () => {
    const instance = await probe('granted');

    instance.telemetry.markDirty(['dev-1'], { previousZoneId: 'zone-1' });

    expect(markDirty).toHaveBeenCalledWith(['dev-1'], {
      previousZoneId: 'zone-1',
    });
  });

  it('forwards model updates and deletes to the hub sync for a plugin with db:full', async () => {
    const instance = await probe('granted');

    await instance.telemetry.markModelDirty('model-1');
    const deleted = await instance.telemetry.deleteModel('model-1', async () => 'gone');

    expect(markModelDirty).toHaveBeenCalledWith('model-1');
    expect(deleteModel).toHaveBeenCalledWith('model-1', expect.any(Function));
    expect(deleted).toBe('gone');
  });

  it('gives a throwing stand-in to a plugin without db:full', async () => {
    const instance = await probe('denied');

    expect(() => instance.telemetry.markDirty(['dev-1'])).toThrow(
      'Plugin "denied" injects PLUGIN_DEVICE_TELEMETRY without dataAccess: \'full\' in its manifest and the db:full grant',
    );
  });
});
