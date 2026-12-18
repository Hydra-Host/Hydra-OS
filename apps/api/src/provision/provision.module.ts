import { Module } from '@nestjs/common';
import { CloudInitProcessor } from '@repo/lifecycle/cloud-init';
import { ProvisionValidatorService } from './processors';

@Module({
  providers: [CloudInitProcessor, ProvisionValidatorService],
  exports: [CloudInitProcessor, ProvisionValidatorService],
})
export class ProvisionModule {}
