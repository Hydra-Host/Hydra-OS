import { Module } from '@nestjs/common';

import { createIcmpService } from './icmp.service';
import { ICMP_SERVICE_FACTORY, type IcmpService, type IcmpServiceFactory } from './icmp.types';

const icmpServiceFactory: IcmpServiceFactory = {
  create(jobId: string): IcmpService {
    return createIcmpService(jobId);
  },
};

@Module({
  providers: [{ provide: ICMP_SERVICE_FACTORY, useValue: icmpServiceFactory }],
  exports: [ICMP_SERVICE_FACTORY],
})
export class MonitoringIcmpServiceModule {}
