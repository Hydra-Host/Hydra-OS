import { getPluginConfigToken } from '@hydrahost/plugin-sdk';
import { PLUGIN_OPERATOR_ADMIN_ORG, PluginOperatorGuard } from '@hydrahost/plugin-sdk/nest';
import { type FactoryProvider, Module } from '@nestjs/common';

import type { RedisCloudZoneAclConfig } from '../schemas';
import { RedisCloudApiClient } from './rediscloud-api-client';
import { ZoneAclEventSubscriber } from './zone-acl-event-subscriber';
import { ZoneAclLedgerRepository } from './zone-acl-ledger.repository';
import { ZoneAclOperatorService } from './zone-acl-operator.service';
import { ZoneAclProvisionerService } from './zone-acl-provisioner.service';
import { ZoneAclReconcileController } from './zone-acl-reconcile.controller';
import { ZoneAclReconciler } from './zone-acl-reconciler.service';
import { ZoneAclRunService } from './zone-acl-run.service';

export const REDISCLOUD_OPERATOR_ADMIN_ORG_PROVIDER: FactoryProvider<string> = {
  provide: PLUGIN_OPERATOR_ADMIN_ORG,
  useFactory: (config: RedisCloudZoneAclConfig) => config.adminOrganizationId,
  inject: [getPluginConfigToken('rediscloud-zone-acl')],
};

@Module({
  controllers: [ZoneAclReconcileController],
  providers: [
    RedisCloudApiClient,
    ZoneAclLedgerRepository,
    ZoneAclProvisionerService,
    ZoneAclEventSubscriber,
    ZoneAclReconciler,
    ZoneAclRunService,
    ZoneAclOperatorService,
    PluginOperatorGuard,
    REDISCLOUD_OPERATOR_ADMIN_ORG_PROVIDER,
  ],
})
export class RedisCloudZoneAclModule {}
