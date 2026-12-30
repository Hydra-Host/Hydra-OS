import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';

import { ZoneCryptoConfig } from './zone-crypto.config';
import { ZoneCryptoRepository } from './zone-crypto.repository';

// The hub key and the enrollment lookup, apart from ZoneCryptoModule so that modules ZonesModule imports can seal without a cycle.
@Module({
  imports: [PrismaModule],
  providers: [ZoneCryptoConfig, ZoneCryptoRepository],
  exports: [ZoneCryptoConfig, ZoneCryptoRepository],
})
export class ZoneCryptoCoreModule {}
