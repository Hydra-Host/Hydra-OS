import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hgxAmiMultiSystemBlob, serveBlob } from '../../../../redfish/__test__/hgx-ami-multi-system.testutil';
import type { RedfishDevice } from '../../../../redfish/vendor/base/base';
import { RedfishTeeHandler } from '../../../../redfish/vendor/base/tee';
import type { SagaContext } from '../../../../saga-framework/saga.types';
import {
  clearActiveZoneCryptoSnapshot,
  setActiveZoneCryptoSnapshot,
} from '../../../../zone-crypto/zone-crypto.service';
import { verifyTee } from '../../../redfish-operations';
import { ZONE_CRYPTO_SNAPSHOT, sealedBmcPayload } from '../../../steps/__test__/sealed-bmc.testutil';
import { TeeConfigStep } from '../tee-config.step';

function makeContext(payload: Record<string, unknown>): SagaContext {
  return {
    planId: 'plan-1',
    stepName: 'tee_config',
    deviceId: 'device-1',
    payload,
    jobId: 'job-abc',
    attempt: 0,
    metadata: {},
    stepResults: {},
  };
}

const createRedfishService = (jobId: string) =>
  Promise.resolve({
    setTee: vi.fn(),
    reliableBoot: vi.fn(),
    verifyTee: async (device: RedfishDevice) => {
      const handler = new RedfishTeeHandler(device, device.jobId ?? jobId);
      serveBlob(handler, hgxAmiMultiSystemBlob());
      await handler.discover();
      return handler.verifyTee();
    },
  });

beforeEach(() => setActiveZoneCryptoSnapshot(ZONE_CRYPTO_SNAPSHOT));
afterEach(() => {
  clearActiveZoneCryptoSnapshot();
  vi.restoreAllMocks();
});

describe('TeeConfigStep on an HGX host whose BMC lists the GPU baseboard first', () => {
  it('passes the already-enabled skip path instead of exhausting bmc-unreachable retries', async () => {
    const logger = {
      info: vi.fn().mockResolvedValue(undefined),
      warning: vi.fn().mockResolvedValue(undefined),
    };
    const redfish = {
      enableTee: vi.fn(),
      disableTee: vi.fn(),
      verifyTee: (deviceId: string, bmcIp: string, username: string, password: string, jobId: string) =>
        verifyTee(deviceId, bmcIp, username, password, jobId, { createRedfishService }),
    };
    const step = new TeeConfigStep(redfish, logger);

    const result = await step.execute(makeContext({ ...sealedBmcPayload(), tee_requested: true, tee_enabled: true }));

    expect(result).toEqual({ skipped: true, reason: 'current=true, requested=true' });
    expect(logger.warning).toHaveBeenCalledWith('TEE verification is not available for this hardware', {
      jobId: 'job-abc',
    });
    expect(redfish.enableTee).not.toHaveBeenCalled();
  });
});
