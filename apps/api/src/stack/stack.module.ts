import { Module, type OnModuleInit } from '@nestjs/common';
import { consoleLogger, type Dispatcher, SimulatedDispatcher } from '@repo/stack-core';

import { DeploymentsModule } from '../deployments/deployments.module';
import { LifecycleModule } from '../lifecycle/lifecycle.module';
import { ZctrlModule } from '../zctrl/zctrl.module';
import { assertRegistryPolicyConfigured } from './oci-load';
import { OrgDeviceAllocator } from './org-device-allocator';
import { PrismaStackStore } from './prisma-stack-store';
import { ReconcileLoopService } from './reconcile-loop.service';
import { StackEngineService } from './stack-engine.service';
import { StackProvisioningService } from './stack-provisioning.service';
import { StackController } from './stack.controller';
import { StackService } from './stack.service';
import { STACK_DISPATCHER } from './stack.tokens';

@Module({
  imports: [ZctrlModule, DeploymentsModule, LifecycleModule],
  controllers: [StackController],
  providers: [
    StackProvisioningService,
    PrismaStackStore,
    OrgDeviceAllocator,
    {
      // Steps execute in-process only; nothing reaches a host until a real dispatcher replaces this.
      provide: STACK_DISPATCHER,
      useFactory: (): Dispatcher => new SimulatedDispatcher({ logger: consoleLogger }),
    },
    StackEngineService,
    StackService,
    ReconcileLoopService,
  ],
  exports: [StackEngineService, StackService],
})
export class StackModule implements OnModuleInit {
  onModuleInit(): void {
    assertRegistryPolicyConfigured();
  }
}
