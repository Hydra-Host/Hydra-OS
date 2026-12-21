import { Module } from '@nestjs/common';
import { InstanceOperatorGuard } from 'src/auth/guards/instance-operator.guard';
import { PrismaModule } from 'src/prisma/prisma.module';
import { ZonesModule } from 'src/zones/zones.module';

import { ZoneRegistrationTokenGuard } from './guards/zone-registration-token.guard';
import { ZoneCryptoBackupService } from './zone-crypto-backup.service';
import { ZoneCryptoConfig } from './zone-crypto.config';
import { ZoneCryptoController } from './zone-crypto.controller';
import { ZoneCryptoRepository } from './zone-crypto.repository';
import { ZoneCryptoService } from './zone-crypto.service';
import { ZoneRegistrationTokenController } from './zone-registration-token.controller';
import { ZoneRegistrationTokenService } from './zone-registration-token.service';

@Module({
  imports: [PrismaModule, ZonesModule],
  controllers: [ZoneCryptoController, ZoneRegistrationTokenController],
  providers: [
    ZoneCryptoBackupService,
    ZoneCryptoConfig,
    ZoneCryptoRepository,
    ZoneCryptoService,
    ZoneRegistrationTokenGuard,
    ZoneRegistrationTokenService,
    InstanceOperatorGuard,
  ],
  exports: [ZoneCryptoConfig, ZoneCryptoRepository],
})
export class ZoneCryptoModule {}
