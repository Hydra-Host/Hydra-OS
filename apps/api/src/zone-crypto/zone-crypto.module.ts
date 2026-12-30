import { Module } from '@nestjs/common';
import { InstanceOperatorGuard } from 'src/auth/guards/instance-operator.guard';
import { PrismaModule } from 'src/prisma/prisma.module';
import { ZonesModule } from 'src/zones/zones.module';

import { ZoneRegistrationTokenGuard } from './guards/zone-registration-token.guard';
import { ZoneCryptoBackupService } from './zone-crypto-backup.service';
import { ZoneCryptoCoreModule } from './zone-crypto-core.module';
import { ZoneCryptoController } from './zone-crypto.controller';
import { ZoneCryptoService } from './zone-crypto.service';
import { ZoneRegistrationTokenController } from './zone-registration-token.controller';
import { ZoneRegistrationTokenService } from './zone-registration-token.service';

@Module({
  imports: [PrismaModule, ZonesModule, ZoneCryptoCoreModule],
  controllers: [ZoneCryptoController, ZoneRegistrationTokenController],
  providers: [
    ZoneCryptoBackupService,
    ZoneCryptoService,
    ZoneRegistrationTokenGuard,
    ZoneRegistrationTokenService,
    InstanceOperatorGuard,
  ],
  exports: [ZoneCryptoCoreModule],
})
export class ZoneCryptoModule {}
