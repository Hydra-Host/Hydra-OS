import { Module } from '@nestjs/common';
import { ContextModule } from 'src/common/context/context.module';
import { LoggerModule } from 'src/logger/logger.module';
import { PrismaModule } from 'src/prisma/prisma.module';
import { OperatorMaintenanceController } from './operator-maintenance.controller';
import { OperatorMaintenanceService } from './operator-maintenance.service';

@Module({
  imports: [PrismaModule, ContextModule, LoggerModule.forRoot()],
  controllers: [OperatorMaintenanceController],
  providers: [OperatorMaintenanceService],
})
export class MaintenanceWindowsModule {}
