import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RedfishSessionWarning } from '../../../../redfish/index.js';
import type { SagaContext, StepWarning } from '../../../../saga-framework/saga.types';
import { createRedfishService } from '../../../redfish.service';
import { clearZoneCrypto, installZoneCrypto, sealedBmcPayload } from '../../../steps/__test__/sealed-bmc.testutil';
import { RedfishCommandStep } from '../../../steps/redfish-command.step';
import { IdentityWarningLedger } from '../../identity-warning-ledger';
import { DisableOsBootStep } from '../disable-os-boot.step';
import { RedfishStandardizeStep } from '../redfish-standardize.step';
import { TeeConfigStep } from '../tee-config.step';

const WARNING: RedfishSessionWarning = {
  jobId: 'job-abc',
  deviceId: 'device-1',
  resolvedStack: 'aivres-openbmc',
  routingStack: 'ami-megarac',
  tag: 'ami.openbmc.intel',
  identityWarning: null,
  divergence: {
    resolvedStack: 'aivres-openbmc',
    routingStack: 'ami-megarac',
    legacyProfile: 'AmiVendorProfile',
    tag: 'ami.openbmc.intel',
  },
};

const ATTACHED: StepWarning = {
  code: 'stackDivergence',
  message: 'redfish stack divergence: resolved aivres-openbmc, routed ami-megarac, tag ami.openbmc.intel',
};

function context(payload: Record<string, unknown>, attachWarning: SagaContext['attachWarning']): SagaContext {
  return {
    planId: 'plan-1',
    stepName: 'step-1',
    deviceId: 'device-1',
    payload,
    jobId: 'job-abc',
    attempt: 0,
    metadata: {},
    stepResults: {},
    attachWarning,
  };
}

function ledgerWithWarning(): IdentityWarningLedger {
  const ledger = new IdentityWarningLedger();
  ledger.record(WARNING);
  return ledger;
}

const LOGGER = {
  info: vi.fn().mockResolvedValue(undefined),
  warning: vi.fn().mockResolvedValue(undefined),
  error: vi.fn().mockResolvedValue(undefined),
};

beforeEach(() => installZoneCrypto());
afterEach(() => clearZoneCrypto());

describe('identity warnings on Redfish steps', () => {
  it('disable_os_boot attaches the job warning and keeps its result', async () => {
    const attach = vi.fn();
    const step = new DisableOsBootStep({ disableOsBootOptions: vi.fn().mockResolvedValue(true) }, ledgerWithWarning());

    await expect(step.execute(context(sealedBmcPayload(), attach))).resolves.toEqual({ success: true });
    expect(attach.mock.calls).toEqual([[ATTACHED]]);
  });

  it('disable_os_boot drains the job warnings when it fails', async () => {
    const ledger = ledgerWithWarning();
    const step = new DisableOsBootStep({ disableOsBootOptions: vi.fn().mockResolvedValue(false) }, ledger);

    await expect(step.execute(context(sealedBmcPayload(), vi.fn()))).rejects.toThrow(/disableOsBootOptions failed/);
    expect(ledger.take('job-abc')).toEqual([]);
  });

  it('redfish_standardize attaches the job warning and keeps its result', async () => {
    const attach = vi.fn();
    const step = new RedfishStandardizeStep(
      { redfishStandardize: vi.fn().mockResolvedValue({ BootMode: 'Uefi' }) },
      ledgerWithWarning(),
    );

    await expect(step.execute(context(sealedBmcPayload(), attach))).resolves.toEqual({
      bios_params: { BootMode: 'Uefi' },
    });
    expect(attach.mock.calls).toEqual([[ATTACHED]]);
  });

  it('tee_config attaches the job warning on its skip path', async () => {
    const attach = vi.fn();
    const redfish = { enableTee: vi.fn(), disableTee: vi.fn(), verifyTee: vi.fn() };
    const step = new TeeConfigStep(redfish, LOGGER, ledgerWithWarning());

    await expect(
      step.execute(context({ ...sealedBmcPayload(), tee_requested: false, tee_enabled: false }, attach)),
    ).resolves.toEqual({ skipped: true, reason: 'current=false, requested=false' });
    expect(attach.mock.calls).toEqual([[ATTACHED]]);
  });

  it('redfish_command attaches the job warning and keeps its result', async () => {
    const attach = vi.fn();
    const factory = {
      create: async ({ jobId }: { jobId: string }) =>
        createRedfishService(jobId, {
          bootHandlerFactory: () => ({ discover: async () => {}, reliableBoot: async () => {} }),
        }),
    };
    const step = new RedfishCommandStep(factory, LOGGER, ledgerWithWarning());

    await expect(step.execute(context({ ...sealedBmcPayload(), command: 'reliable_boot' }, attach))).resolves.toEqual({
      success: true,
    });
    expect(attach.mock.calls).toEqual([[ATTACHED]]);
  });
});
