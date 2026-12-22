// PluginManagementModule resolves each of its providers, with the global modules of the hub stubbed.
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';

import { ContextModule } from '../../common/context/context.module';
import { ContextService } from '../../common/context/context.service';
import { PrismaClient } from '../../prisma/prisma.client';
import { PrismaModule } from '../../prisma/prisma.module';
import { BootRecordService } from '../boot-record.service';
import { PLUGIN_LAYER_STORE } from '../plugin-layer-store';
import { PluginManagementController } from '../plugin-management.controller';
import { PluginManagementModule } from '../plugin-management.module';
import { PluginManagementService } from '../plugin-management.service';
import { PrismaPluginLayerStore } from '../prisma-plugin-layer-store';

@Global()
@Module({ providers: [{ provide: PrismaClient, useValue: {} }], exports: [PrismaClient] })
class StubPrismaModule {}

@Global()
@Module({ providers: [{ provide: ContextService, useValue: {} }], exports: [ContextService] })
class StubContextModule {}

const LOGGERS = [PluginManagementService, BootRecordService].map((owner) => ({
  provide: `LoggerService${owner.name}`,
  useValue: {},
}));

@Global()
@Module({ providers: LOGGERS, exports: LOGGERS })
class StubLoggerModule {}

describe('PluginManagementModule', () => {
  it('resolves the controller, the services and the Prisma store behind the store token', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [StubLoggerModule, PluginManagementModule] })
      .overrideModule(PrismaModule)
      .useModule(StubPrismaModule)
      .overrideModule(ContextModule)
      .useModule(StubContextModule)
      .compile();

    expect(moduleRef.get(PluginManagementController)).toBeInstanceOf(PluginManagementController);
    expect(moduleRef.get(PluginManagementService, { strict: false })).toBeInstanceOf(PluginManagementService);
    expect(moduleRef.get(BootRecordService, { strict: false })).toBeInstanceOf(BootRecordService);
    expect(moduleRef.get(PLUGIN_LAYER_STORE, { strict: false })).toBeInstanceOf(PrismaPluginLayerStore);

    await moduleRef.close();
  });
});
