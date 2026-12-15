import { Module } from '@nestjs/common';

import { MonitoringIcmpServiceModule } from './icmp-service.module';
import { MonitoringIcmpController } from './icmp.controller';

@Module({
  imports: [MonitoringIcmpServiceModule],
  controllers: [MonitoringIcmpController],
  exports: [MonitoringIcmpServiceModule],
})
export class MonitoringIcmpModule {}
