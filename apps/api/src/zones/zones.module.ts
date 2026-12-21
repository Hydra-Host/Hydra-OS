import { Module } from '@nestjs/common';
import { ContextModule } from 'src/common/context/context.module';
import { IpamModule } from 'src/ipam/ipam.module';
import { LoggerModule } from 'src/logger/logger.module';
import { PrismaModule } from 'src/prisma/prisma.module';
import { RegionsModule } from 'src/regions/regions.module';
import { DeviceRecordModule } from 'src/zctrl/device-record/device-record.module';
import { DhcpConfigModule } from 'src/zctrl/dhcp/dhcp-config.module';
import { DnsConfigModule } from 'src/zctrl/dns/dns-config.module';
import { DnsRecordsModule } from 'src/zctrl/dns/dns-records.module';
import { TelegrafConfigModule } from 'src/zctrl/telegraf/telegraf-config.module';
import { DhcpLeasesController } from './dhcp-leases.controller';
import { DhcpLeasesService } from './dhcp-leases.service';
import { DnsConfigController } from './dns-config.controller';
import { DnsConfigService } from './dns-config.service';
import { OrganizationSuspensionSubscriber } from './organization-suspension.subscriber';
import { ServiceTuningController } from './service-tuning.controller';
import { ServiceTuningService } from './service-tuning.service';
import { TelemetrySettingsController } from './telemetry-settings.controller';
import { TelemetrySettingsService } from './telemetry-settings.service';
import { ZoneCreationPolicy } from './zone-creation-policy';
import { ZoneLiveOsController } from './zone-live-os.controller';
import { ZoneLiveOsService } from './zone-live-os.service';
import { ZoneRedisAclService } from './zone-redis-acl.service';
import { ZonesController } from './zones.controller';
import { ZonesService } from './zones.service';

@Module({
  imports: [
    PrismaModule,
    ContextModule,
    LoggerModule.forRoot(),
    RegionsModule,
    IpamModule,
    DhcpConfigModule,
    DnsConfigModule,
    DnsRecordsModule,
    DeviceRecordModule,
    TelegrafConfigModule,
  ],
  controllers: [
    ZonesController,
    DnsConfigController,
    DhcpLeasesController,
    ServiceTuningController,
    TelemetrySettingsController,
    ZoneLiveOsController,
  ],
  providers: [
    ZonesService,
    ZoneCreationPolicy,
    ZoneRedisAclService,
    OrganizationSuspensionSubscriber,
    DnsConfigService,
    DhcpLeasesService,
    ServiceTuningService,
    TelemetrySettingsService,
    ZoneLiveOsService,
  ],
  exports: [ZonesService, ZoneRedisAclService],
})
export class ZonesModule {}
