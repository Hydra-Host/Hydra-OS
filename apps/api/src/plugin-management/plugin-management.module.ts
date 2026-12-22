import { Module } from '@nestjs/common';

import { ContextModule } from '../common/context/context.module';
import { PrismaModule } from '../prisma/prisma.module';
import { BootRecordService } from './boot-record.service';
import { PLUGIN_LAYER_STORE } from './plugin-layer-store';
import { PluginManagementController } from './plugin-management.controller';
import { PluginManagementService } from './plugin-management.service';
import { PrismaPluginLayerStore } from './prisma-plugin-layer-store';

@Module({
  imports: [PrismaModule, ContextModule],
  controllers: [PluginManagementController],
  providers: [
    PluginManagementService,
    BootRecordService,
    { provide: PLUGIN_LAYER_STORE, useClass: PrismaPluginLayerStore },
  ],
})
export class PluginManagementModule {}
