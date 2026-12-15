import { getPluginConfigToken } from '@hydrahost/plugin-sdk';
import { PLUGIN_OPERATOR_ADMIN_ORG, PluginOperatorGuard } from '@hydrahost/plugin-sdk/nest';
import { type FactoryProvider, Module } from '@nestjs/common';

import type { NetbirdZoneAccessConfig } from '../schemas';
import { ZctrlSetupKeyRepository } from './bridge-setup-key.repository';
import { ZctrlSetupKeyService } from './bridge-setup-key.service';
import { GrantRepository } from './grant.repository';
import { HydraOsStateReader } from './hydraos-state.reader';
import { JitGrantService } from './jit-grant.service';
import { NetbirdApiClient } from './netbird-api.client';
import { LedgerRepository } from './netbird-ledger.repository';
import { NetbirdLocks } from './netbird-locks';
import { TopologyReconcilerService } from './netbird-topology-reconciler.service';
import { NetbirdZoneAccessEventSubscribers } from './netbird-zone-access-event-subscribers';
import { NetbirdZoneAccessController } from './netbird-zone-access.controller';
import { NetworkResourceRepository } from './network-resource.repository';
import { ReconcileAllRunner } from './reconcile-all.runner';
import { ReconcileCron } from './reconcile.cron';

export const NETBIRD_OPERATOR_ADMIN_ORG_PROVIDER: FactoryProvider<string> = {
  provide: PLUGIN_OPERATOR_ADMIN_ORG,
  useFactory: (config: NetbirdZoneAccessConfig) => config.adminOrganizationId,
  inject: [getPluginConfigToken('netbird-zone-access')],
};

@Module({
  controllers: [NetbirdZoneAccessController],
  providers: [
    NetbirdApiClient,
    HydraOsStateReader,
    LedgerRepository,
    NetworkResourceRepository,
    ZctrlSetupKeyRepository,
    GrantRepository,
    NetbirdLocks,
    TopologyReconcilerService,
    JitGrantService,
    ZctrlSetupKeyService,
    ReconcileAllRunner,
    ReconcileCron,
    NetbirdZoneAccessEventSubscribers,
    PluginOperatorGuard,
    NETBIRD_OPERATOR_ADMIN_ORG_PROVIDER,
  ],
})
export class NetbirdZoneAccessModule {}
