import { DynamicModule, Module, Provider } from '@nestjs/common';

import { NetplanAtomService } from '../../zctrl-network/netplan-atom.service';

import {
  INITRD_NETPLAN_ATOM,
  INITRD_NETPLAN_LOGGER,
  InitrdNetplanService,
  type InitrdNetplanLogger,
  type NetplanAtomLike,
} from './initrd-netplan.service';

export interface NetplanModuleOptions {
  netplanAtom?: NetplanAtomLike;
  logger?: InitrdNetplanLogger;
}

@Module({})
export class NetplanModule {
  static forRoot(options: NetplanModuleOptions): DynamicModule {
    const netplanAtomProvider: Provider =
      options.netplanAtom !== undefined
        ? { provide: INITRD_NETPLAN_ATOM, useValue: options.netplanAtom }
        : { provide: INITRD_NETPLAN_ATOM, useExisting: NetplanAtomService };

    const providers: Provider[] = [
      netplanAtomProvider,
      ...(options.logger ? [{ provide: INITRD_NETPLAN_LOGGER, useValue: options.logger } satisfies Provider] : []),
      InitrdNetplanService,
    ];
    return {
      module: NetplanModule,
      global: true,
      providers,
      exports: [InitrdNetplanService],
    };
  }
}
