import { Module } from '@nestjs/common';
import { DeviceSecretModule } from 'src/device-secret/device-secret.module';
import { JobsModule } from 'src/jobs/jobs.module';
import { LifecycleModule } from 'src/lifecycle/lifecycle.module';
import { LoggerModule } from 'src/logger/logger.module';
import { PrismaModule } from 'src/prisma/prisma.module';
import { DhcpConfigModule } from 'src/zctrl/dhcp/dhcp-config.module';
import { ZctrlModule } from 'src/zctrl/zctrl.module';
import {
  CommissioningDiagnosticsService,
  OperatorCommissioningDiagnosticsService,
} from './commissioning-diagnostics.service';
import { CommissioningController } from './commissioning.controller';
import { CommissioningService, OperatorCommissioningService } from './commissioning.service';
import { DiscoveryPendingReader } from './discovery-pending.reader';
import { HostPluginCommissioningRequests } from './host-plugin-commissioning-requests';

@Module({
  imports: [
    PrismaModule,
    LoggerModule.forRoot(),
    ZctrlModule,
    DeviceSecretModule,
    JobsModule,
    DhcpConfigModule,
    LifecycleModule,
  ],
  controllers: [CommissioningController],
  providers: [
    CommissioningService,
    CommissioningDiagnosticsService,
    OperatorCommissioningService,
    OperatorCommissioningDiagnosticsService,
    DiscoveryPendingReader,
    HostPluginCommissioningRequests,
  ],
  exports: [CommissioningService, HostPluginCommissioningRequests],
})
export class CommissioningModule {}
