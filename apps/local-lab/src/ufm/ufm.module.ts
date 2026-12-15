import { Module } from '@nestjs/common';

import { UfmSimService } from './ufm-sim.service';
import { UfmController } from './ufm.controller';

@Module({
  controllers: [UfmController],
  providers: [{ provide: UfmSimService, useFactory: () => new UfmSimService() }],
})
export class UfmModule {}
