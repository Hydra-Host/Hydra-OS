import type { GoldenTape } from '../../../../__test__/golden-transcript';
import {
  disableOsBootOptions,
  disableTee,
  enableTee,
  type RedfishOperationsDeps,
  verifyTee,
} from '../../../redfish-operations';
import { RedfishBootHandler, type RedfishDevice, RedfishTeeHandler } from '../../../../redfish/index.js';
import type { RedfishRequester } from '../../../../redfish/vendor/base/base';
import type { TeeSetResult, TeeVerificationResult } from '../../../../redfish/vendor/base/tee';

type BmcArgs = [deviceId: string, bmcIp: string, username: string, password: string, jobId: string];

export interface TapedRedfishOps {
  enableTee(...args: BmcArgs): Promise<TeeSetResult>;
  disableTee(...args: BmcArgs): Promise<TeeSetResult>;
  verifyTee(...args: BmcArgs): Promise<TeeVerificationResult>;
  disableOsBootOptions(...args: BmcArgs): Promise<boolean>;
}

export interface RecordingLogger {
  readonly lines: string[];
  info(message: string): Promise<void>;
  warning(message: string): Promise<void>;
  error(message: string): Promise<void>;
}

export function fakeRedfishDeps(requester: RedfishRequester): RedfishOperationsDeps {
  return {
    createRedfishService: (jobId: string) =>
      Promise.resolve({
        reliableBoot: async (device: RedfishDevice): Promise<void> => {
          const handler = new RedfishBootHandler(device, device.jobId ?? jobId, requester);
          await handler.discover();
          await handler.reliableBoot();
        },
        setTee: async (device: RedfishDevice, newSetting: boolean): Promise<boolean> => {
          const handler = new RedfishTeeHandler(device, device.jobId ?? jobId, requester);
          await handler.discover();
          return handler.setTee(newSetting);
        },
        verifyTee: async (device: RedfishDevice): Promise<TeeVerificationResult> => {
          const handler = new RedfishTeeHandler(device, device.jobId ?? jobId, requester);
          await handler.discover();
          return handler.verifyTee();
        },
      }),
  };
}

export function tapedRedfishOps(requester: RedfishRequester, tape: GoldenTape): TapedRedfishOps {
  const deps = fakeRedfishDeps(requester);
  return {
    enableTee: (...args) => {
      tape.phase('enable');
      return enableTee(...args, deps);
    },
    disableTee: (...args) => {
      tape.phase('disable');
      return disableTee(...args, deps);
    },
    verifyTee: (...args) => {
      tape.phase('verify');
      return verifyTee(...args, deps);
    },
    disableOsBootOptions: (...args) => {
      tape.phase('disable-os-boot');
      return disableOsBootOptions(...args, deps);
    },
  };
}

export function recordingLogger(): RecordingLogger {
  const lines: string[] = [];
  return {
    lines,
    info: (message) => {
      lines.push(`INFO ${message}`);
      return Promise.resolve();
    },
    warning: (message) => {
      lines.push(`WARN ${message}`);
      return Promise.resolve();
    },
    error: (message) => {
      lines.push(`ERROR ${message}`);
      return Promise.resolve();
    },
  };
}
