import { Module, forwardRef } from '@nestjs/common';
import { InstanceOperatorGuard } from 'src/auth/guards/instance-operator.guard';
import { RedisModule } from 'src/common/redis';
import { PrismaModule } from 'src/prisma/prisma.module';
import { ZctrlModule } from 'src/zctrl/zctrl.module';
import { ZoneCryptoModule } from 'src/zone-crypto/zone-crypto.module';
import { ZoneSecretModule } from 'src/zone-secret/zone-secret.module';

import { TelegrafConfigModule } from 'src/zctrl/telegraf/telegraf-config.module';
import { DeviceSecretAccessService } from './device-secret-access.service';
import { DeviceSecretAtomPublisher } from './device-secret-atom-publisher.service';
import { DeviceSecretCoreModule } from './device-secret-core.module';
import { DeviceSecretController } from './device-secret.controller';
import { SecretRevealLimitService } from './secret-reveal-limit.service';
import { SecretRevealConfig } from './secret-reveal.config';

@Module({
  imports: [
    DeviceSecretCoreModule,
    PrismaModule,
    ZoneCryptoModule,
    RedisModule,
    forwardRef(() => ZctrlModule),
    forwardRef(() => ZoneSecretModule),
    TelegrafConfigModule,
  ],
  controllers: [DeviceSecretController],
  providers: [
    DeviceSecretAccessService,
    DeviceSecretAtomPublisher,
    InstanceOperatorGuard,
    SecretRevealConfig,
    SecretRevealLimitService,
  ],
  exports: [DeviceSecretCoreModule, DeviceSecretAtomPublisher, DeviceSecretAccessService],
})
export class DeviceSecretModule {}
