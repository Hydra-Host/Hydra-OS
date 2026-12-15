import { PLUGIN_ZONE_REDIS_CREDENTIAL_RECORD } from '@hydrahost/plugin-sdk';
import { Global, Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';

import { HostPluginZoneRedisCredentialRecord } from './host-plugin-zone-redis-credential-record';

@Global()
@Module({
  imports: [PrismaModule],
  providers: [
    HostPluginZoneRedisCredentialRecord,
    { provide: PLUGIN_ZONE_REDIS_CREDENTIAL_RECORD, useExisting: HostPluginZoneRedisCredentialRecord },
  ],
  exports: [PLUGIN_ZONE_REDIS_CREDENTIAL_RECORD],
})
export class ZoneRedisCredentialModule {}
