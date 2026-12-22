import { Module } from '@nestjs/common';
import { ContextModule } from 'src/common/context/context.module';
import { PrismaModule } from 'src/prisma/prisma.module';
import { TagModule } from 'src/tags/tag.module';
import { ZctrlEgressService } from './zctrl-egress.service';
import { ZctrlPresenceReconcilerService } from './zctrl-presence-reconciler.service';
import { ZctrlsController } from './zctrls.controller';
import { ZctrlsService } from './zctrls.service';
import { ZoneCapabilityReader } from './zone-capability.reader';

@Module({
  imports: [PrismaModule, ContextModule, TagModule],
  controllers: [ZctrlsController],
  providers: [ZctrlsService, ZctrlEgressService, ZctrlPresenceReconcilerService, ZoneCapabilityReader],
  exports: [ZctrlsService, ZoneCapabilityReader],
})
export class DcimZctrlsModule {}
