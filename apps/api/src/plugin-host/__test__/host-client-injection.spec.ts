// proves the boot check refuses a plugin module that injects the host PrismaClient class token without the db:full
// capability, in each injection form, and leaves granted plugins, PLUGIN_PRISMA_CLIENT users and host modules alone.
import { PLUGIN_PRISMA_CLIENT } from '@hydrahost/plugin-sdk';
import {
  Controller,
  forwardRef,
  Inject,
  Injectable,
  Module,
  type DynamicModule,
  type ModuleMetadata,
  type Type,
} from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PrismaClient } from '../../prisma/prisma.client';
import { assertNoHostClientInjection, hostModuleClasses } from '../host-client-injection';
import { shareScopedModules } from '../scoped-module-imports';

const registry = vi.hoisted(() => {
  const entries: unknown[] = [];
  const capabilities = new Map<string, { gates: string[]; csp: object; dataAccess: boolean }>();
  return { entries, capabilities };
});

vi.mock('@hydrahost/plugins-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hydrahost/plugins-config')>();
  return { ...actual, default: registry.entries, pluginCapabilities: registry.capabilities };
});

const SCOPED_TOKEN = Symbol('scoped-fixture-token');

@Injectable()
class BareParameterService {
  constructor(readonly db: PrismaClient) {}
}

@Injectable()
class ExplicitInjectService {
  constructor(@Inject(PrismaClient) readonly db: unknown) {}
}

@Injectable()
class ForwardRefInjectService {
  constructor(@Inject(forwardRef(() => PrismaClient)) readonly db: unknown) {}
}

@Injectable()
class PropertyInjectService {
  @Inject(PrismaClient) readonly db: unknown;
}

@Controller('fixture')
class BareParameterController {
  constructor(readonly db: PrismaClient) {}
}

@Injectable()
class PluginTokenService {
  constructor(@Inject(PLUGIN_PRISMA_CLIENT) readonly db: PrismaClient) {}
}

@Injectable()
class ScopedTokenService {
  constructor(@Inject(SCOPED_TOKEN) readonly scoped: unknown) {}
}

@Injectable()
class HostService {
  constructor(readonly db: PrismaClient) {}
}

@Module({ providers: [HostService], exports: [HostService] })
class HostDomainModule {}

@Module({ imports: [HostDomainModule] })
class HostRootModule {}

function pluginModule(metadata: ModuleMetadata): Type<unknown> {
  @Module(metadata)
  class FixturePluginModule {}
  return FixturePluginModule;
}

async function check(moduleClass: Type<unknown>, dataAccess = false): Promise<void> {
  const modules = await hostModuleClasses(HostRootModule);
  await assertNoHostClientInjection({ pluginId: 'fixture', moduleClass, dataAccess }, { modules, client: PrismaClient });
}

function denial(offenders: string): string {
  return `Plugin "fixture" injects the host PrismaClient in ${offenders} without dataAccess: 'full' in its manifest and the db:full grant.`;
}

describe('assertNoHostClientInjection', () => {
  it('refuses a provider with a bare PrismaClient constructor parameter and names the plugin and the provider', async () => {
    await expect(check(pluginModule({ providers: [BareParameterService] }))).rejects.toThrow(
      denial(`${BareParameterService.name} (FixturePluginModule)`),
    );
  });

  it('passes the same module with the db:full capability', async () => {
    await expect(check(pluginModule({ providers: [BareParameterService] }), true)).resolves.toBeUndefined();
  });

  it('passes a provider that injects PLUGIN_PRISMA_CLIENT into a parameter typed as the host client', async () => {
    await expect(check(pluginModule({ providers: [PluginTokenService] }))).resolves.toBeUndefined();
  });

  it.each([
    ['an explicit @Inject', { providers: [ExplicitInjectService] }, ExplicitInjectService.name],
    ['an @Inject of a forwardRef', { providers: [ForwardRefInjectService] }, ForwardRefInjectService.name],
    ['a property @Inject', { providers: [PropertyInjectService] }, PropertyInjectService.name],
    ['a controller parameter', { controllers: [BareParameterController] }, BareParameterController.name],
    [
      'the inject array of a factory provider',
      { providers: [{ provide: 'fixture-factory', useFactory: (db: unknown) => db, inject: [PrismaClient] }] },
      'fixture-factory',
    ],
    [
      'an optional entry of an inject array',
      {
        providers: [
          {
            provide: 'fixture-optional',
            useFactory: (db: unknown) => db,
            inject: [{ token: PrismaClient, optional: true }],
          },
        ],
      },
      'fixture-optional',
    ],
    [
      'a useExisting alias',
      { providers: [{ provide: 'fixture-alias', useExisting: PrismaClient }] },
      'fixture-alias',
    ],
    [
      'a useClass provider',
      { providers: [{ provide: 'fixture-class', useClass: BareParameterService }] },
      'fixture-class',
    ],
  ])('refuses %s', async (_form, metadata: ModuleMetadata, offender) => {
    await expect(check(pluginModule(metadata))).rejects.toThrow(denial(`${offender} (FixturePluginModule)`));
  });

  it('refuses a provider of each module nested under the plugin root', async () => {
    @Module({ providers: [BareParameterService] })
    class StaticNestedModule {}
    @Module({})
    class DynamicNestedModule {}
    @Module({ controllers: [BareParameterController] })
    class ForwardNestedModule {}
    @Module({})
    class AsyncNestedModule {}
    const dynamic: DynamicModule = { module: DynamicNestedModule, providers: [ExplicitInjectService] };
    const pending: Promise<DynamicModule> = Promise.resolve({
      module: AsyncNestedModule,
      providers: [PropertyInjectService],
    });
    const root = pluginModule({ imports: [StaticNestedModule, dynamic, forwardRef(() => ForwardNestedModule), pending] });
    const failure = await check(root).then(
      () => '',
      (error: Error) => error.message,
    );
    expect(failure).toContain(`${BareParameterService.name} (${StaticNestedModule.name})`);
    expect(failure).toContain(`${ExplicitInjectService.name} (${DynamicNestedModule.name})`);
    expect(failure).toContain(`${BareParameterController.name} (${ForwardNestedModule.name})`);
    expect(failure).toContain(`${PropertyInjectService.name} (${AsyncNestedModule.name})`);
  });

  it('leaves a host module that the plugin imports alone', async () => {
    await expect(check(pluginModule({ imports: [HostDomainModule] }))).resolves.toBeUndefined();
  });

  it('refuses a provider that the plugin adds to a host module class through a dynamic module', async () => {
    const wrapped: DynamicModule = {
      module: HostDomainModule,
      providers: [{ provide: 'fixture-wrapped', useFactory: (db: unknown) => db, inject: [PrismaClient] }],
      exports: ['fixture-wrapped'],
    };
    await expect(check(pluginModule({ imports: [wrapped] }))).rejects.toThrow(
      denial(`fixture-wrapped (${HostDomainModule.name})`),
    );
  });

  it('refuses a dynamic module addition to a host module class that the plugin also imports as a class', async () => {
    const wrapped: DynamicModule = {
      module: HostDomainModule,
      providers: [{ provide: 'fixture-wrapped', useFactory: (db: unknown) => db, inject: [PrismaClient] }],
    };
    const refusal = denial(`fixture-wrapped (${HostDomainModule.name})`);
    await expect(check(pluginModule({ imports: [HostDomainModule, wrapped] }))).rejects.toThrow(refusal);
    await expect(check(pluginModule({ imports: [wrapped, HostDomainModule] }))).rejects.toThrow(refusal);
  });

  it('refuses a controller that the plugin adds to a host module class through a dynamic module', async () => {
    const wrapped: DynamicModule = { module: HostDomainModule, controllers: [BareParameterController] };
    await expect(check(pluginModule({ imports: [wrapped] }))).rejects.toThrow(
      denial(`${BareParameterController.name} (${HostDomainModule.name})`),
    );
  });

  it('refuses a provider of a module that the plugin imports through a dynamic module of a host module class', async () => {
    @Module({ providers: [BareParameterService] })
    class SmuggledModule {}
    const wrapped: DynamicModule = { module: HostDomainModule, imports: [SmuggledModule] };
    await expect(check(pluginModule({ imports: [wrapped] }))).rejects.toThrow(
      denial(`${BareParameterService.name} (${SmuggledModule.name})`),
    );
  });

  it('leaves the declared providers of a host module class alone under a dynamic module of the plugin', async () => {
    const wrapped: DynamicModule = { module: HostDomainModule, providers: [PluginTokenService] };
    await expect(check(pluginModule({ imports: [wrapped] }))).resolves.toBeUndefined();
  });

  it('leaves a per-plugin host module that shareScopedModules appended alone', async () => {
    class ScopedHostModule {}
    const scoped: DynamicModule = {
      module: ScopedHostModule,
      providers: [{ provide: SCOPED_TOKEN, useFactory: (db: unknown) => db, inject: [PrismaClient] }],
      exports: [SCOPED_TOKEN],
    };
    @Module({ providers: [ScopedTokenService] })
    class NestedModule {}
    const root = pluginModule({ imports: [NestedModule] });
    shareScopedModules(root, [scoped]);
    await expect(check(root)).resolves.toBeUndefined();
  });
});

describe('AppModule.withPluginBackends', () => {
  const savedEnv = { ...process.env };
  let withPluginBackends: () => Promise<DynamicModule>;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL ??= 'postgresql://stub:stub@localhost:5432/stub';
    process.env.REDIS_URL = 'redis://localhost:6379';
    for (const k of ['BASE_URL', 'S3_ENDPOINT_URL']) process.env[k] ??= 'http://localhost';
    for (const k of ['HH_ENV', 'HYDRAOS_HUB_PRIVATE_KEY', 'S3_ACCESS_KEY_ID', 'S3_BUCKET', 'S3_SECRET_ACCESS_KEY']) {
      process.env[k] ??= 'stub';
    }
    for (const k of ['BETTER_AUTH_SECRET', 'DEVICE_TOKEN_PEPPER']) process.env[k] ??= 'stub';
    const fixture = pluginModule({ providers: [BareParameterService] });
    registry.entries.push({
      enabled: true,
      plugin: { id: 'fixture', name: 'Fixture', backendModule: async () => ({ default: fixture }) },
    });
    const { AppModule } = await import('../../app.module');
    withPluginBackends = () => AppModule.withPluginBackends();
  }, 60_000);

  afterAll(() => {
    process.env = savedEnv;
  });

  it('fails the boot for a mounted plugin that injects the host client without the capability', async () => {
    registry.capabilities.set('fixture', { gates: [], csp: {}, dataAccess: false });
    await expect(withPluginBackends()).rejects.toThrow(
      denial(`${BareParameterService.name} (FixturePluginModule)`),
    );
  });

  it('mounts the same plugin with the db:full capability', async () => {
    registry.capabilities.set('fixture', { gates: [], csp: {}, dataAccess: true });
    const mounted = await withPluginBackends();
    expect(mounted.imports).toHaveLength(1);
  });
});
