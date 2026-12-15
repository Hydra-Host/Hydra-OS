import { getPluginConfigToken, provideContract } from '@hydrahost/plugin-sdk';
import { PLUGIN_OPERATOR_ADMIN_ORG, PluginOperatorGuard } from '@hydrahost/plugin-sdk/nest';
import { type FactoryProvider, Module } from '@nestjs/common';

import type { NetrisConfig } from '../schemas';
import { NetrisClient } from './netris-client';
import { NetrisClusterProvider } from './netris-cluster.provider';
import { NetrisDeviceService } from './netris-device.service';
import { NetrisMappingController } from './netris-mapping.controller';
import { NetrisMappingService } from './netris-mapping.service';
import { NetrisVpcService } from './netris-vpc.service';

export const NETRIS_OPERATOR_ADMIN_ORG_PROVIDER: FactoryProvider<string> = {
  provide: PLUGIN_OPERATOR_ADMIN_ORG,
  useFactory: (config: NetrisConfig) => config.adminOrganizationId,
  inject: [getPluginConfigToken('netris')],
};

@Module({
  controllers: [NetrisMappingController],
  providers: [
    NetrisClient,
    NetrisVpcService,
    NetrisDeviceService,
    NetrisMappingService,
    NetrisClusterProvider,
    provideContract('hydraos/sdn-provider/v1', NetrisClusterProvider),
    PluginOperatorGuard,
    NETRIS_OPERATOR_ADMIN_ORG_PROVIDER,
  ],
})
export class NetrisModule {}
