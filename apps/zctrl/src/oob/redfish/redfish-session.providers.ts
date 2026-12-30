import type { Provider } from '@nestjs/common';

import { isHardwarePlaceholder } from '../../device-record/identifier-kinds';
import {
  BMC_STACKS,
  RedfishSessionFactory,
  type BmcStackTable,
  type RedfishRequester,
  type RedfishSession,
} from '../../redfish/index.js';
import type {
  CreateRedfishServiceFn,
  RedfishOperationsDeps,
  RedfishStandardizeHandlers,
} from '../redfish-operations.js';
import type { BootHandlerLike, RedfishServiceOptions } from '../redfish.service';
import { IdentityWarningLedger } from './identity-warning-ledger';

export const BMC_STACKS_TOKEN = Symbol('BMC_STACKS');

export function createRedfishSessionFactory(
  stacks: BmcStackTable,
  ledger: IdentityWarningLedger,
  requester?: RedfishRequester,
): RedfishSessionFactory {
  return new RedfishSessionFactory({
    stacks,
    isPlaceholder: isHardwarePlaceholder,
    onWarning: (warning) => ledger.record(warning),
    requester,
  });
}

function loadSession(session: RedfishSession): () => Promise<void> {
  return async () => {
    await session.load();
  };
}

function sessionBootHandler(session: RedfishSession): BootHandlerLike {
  return {
    discover: loadSession(session),
    reliableBoot: async () => (await session.bootHandler()).reliableBoot(),
  };
}

export function sessionRedfishOperations(sessions: RedfishSessionFactory): RedfishOperationsDeps {
  const createRedfishService: CreateRedfishServiceFn = async (jobId) => ({
    reliableBoot: async (device) => (await sessions.open(device, device.jobId ?? jobId).bootHandler()).reliableBoot(),
    setTee: async (device, newSetting) =>
      (await sessions.open(device, device.jobId ?? jobId).teeHandler()).setTee(newSetting),
    verifyTee: async (device) => (await sessions.open(device, device.jobId ?? jobId).teeHandler()).verifyTee(),
  });
  const standardizeHandlers: RedfishStandardizeHandlers = {
    createDiscoveryHandler: (device, jobId) => ({ discover: loadSession(sessions.open(device, jobId)) }),
    createBootHandler: (device, jobId) => sessionBootHandler(sessions.open(device, jobId)),
  };
  return { createRedfishService, standardizeHandlers };
}

export function sessionRedfishServiceOptions(sessions: RedfishSessionFactory): RedfishServiceOptions {
  return {
    bootHandlerFactory: (device, jobId) => sessionBootHandler(sessions.open(device, jobId)),
    discoveryHandlerFactory: (device, jobId) => ({ device, discover: loadSession(sessions.open(device, jobId)) }),
    teeHandlerFactory: (device, jobId) => {
      const session = sessions.open(device, jobId);
      return {
        discover: loadSession(session),
        setTee: async (newSetting?: boolean) => (await session.teeHandler()).setTee(newSetting),
        verifyTee: async () => (await session.teeHandler()).verifyTee(),
      };
    },
  };
}

export const REDFISH_SESSION_PROVIDERS: Provider[] = [
  { provide: BMC_STACKS_TOKEN, useValue: BMC_STACKS },
  IdentityWarningLedger,
  {
    provide: RedfishSessionFactory,
    useFactory: (stacks: BmcStackTable, ledger: IdentityWarningLedger) => createRedfishSessionFactory(stacks, ledger),
    inject: [BMC_STACKS_TOKEN, IdentityWarningLedger],
  },
];
