import { describe, expect, it, vi } from 'vitest';

import type { RedfishSessionWarning } from '../../../redfish/index.js';
import type { SagaContext, StepWarning } from '../../../saga-framework/saga.types';
import {
  identityStepWarning,
  IdentityWarningLedger,
  NO_IDENTITY_WARNINGS,
  withIdentityWarnings,
} from '../identity-warning-ledger';

const DIVERGENCE: RedfishSessionWarning = {
  jobId: 'job-1',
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

const UNRESOLVED: RedfishSessionWarning = {
  jobId: 'job-1',
  deviceId: 'device-1',
  resolvedStack: 'unknown',
  routingStack: 'unknown',
  tag: 'dell..r760xa',
  identityWarning: { code: 'controllerGenerationUnknown', families: ['idrac9'] },
  divergence: null,
};

const DIVERGENCE_WARNING: StepWarning = {
  code: 'stackDivergence',
  message: 'redfish stack divergence: resolved aivres-openbmc, routed ami-megarac, tag ami.openbmc.intel',
};

function context(attachWarning: SagaContext['attachWarning'] = vi.fn()): SagaContext {
  return {
    planId: 'plan-1',
    stepName: 'step-1',
    deviceId: 'device-1',
    payload: {},
    jobId: 'job-1',
    attempt: 0,
    metadata: {},
    stepResults: {},
    attachWarning,
  };
}

function ledgerWith(...warnings: RedfishSessionWarning[]): IdentityWarningLedger {
  const ledger = new IdentityWarningLedger();
  for (const warning of warnings) ledger.record(warning);
  return ledger;
}

describe('IdentityWarningLedger', () => {
  it('returns the warnings of a job in order, empties the job on take and keeps the other jobs', () => {
    const ledger = ledgerWith(DIVERGENCE, UNRESOLVED, { ...DIVERGENCE, jobId: 'job-2' });

    expect(ledger.take('job-1')).toEqual([DIVERGENCE, UNRESOLVED]);
    expect(ledger.take('job-1')).toEqual([]);
    expect(ledger.take('job-2')).toEqual([{ ...DIVERGENCE, jobId: 'job-2' }]);
  });
});

describe('identityStepWarning', () => {
  it('names a divergence by its stacks and tag', () => {
    expect(identityStepWarning([DIVERGENCE])).toEqual(DIVERGENCE_WARNING);
  });

  it('lets an unresolved identity outrank a divergence', () => {
    expect(identityStepWarning([DIVERGENCE, UNRESOLVED])).toEqual({
      code: 'controllerGenerationUnknown',
      message: 'redfish identity unresolved: resolved unknown, routed unknown, tag dell..r760xa',
    });
  });

  it('returns null without warnings', () => {
    expect(identityStepWarning([])).toBeNull();
  });
});

describe('withIdentityWarnings', () => {
  it('returns the step result unchanged and attaches nothing when the job has no warnings', async () => {
    const attach = vi.fn();

    const result = await withIdentityWarnings(new IdentityWarningLedger(), context(attach), async () => ({
      success: true,
    }));

    expect(result).toEqual({ success: true });
    expect(attach).not.toHaveBeenCalled();
  });

  it('attaches one warning and keeps the step result unchanged when the job has warnings', async () => {
    const attach = vi.fn();

    const result = await withIdentityWarnings(ledgerWith(DIVERGENCE, DIVERGENCE), context(attach), async () => ({
      success: true,
    }));

    expect(result).toEqual({ success: true });
    expect(attach.mock.calls).toEqual([[DIVERGENCE_WARNING]]);
  });

  it('keeps a warning the step attached itself and still drains the job', async () => {
    const ledger = ledgerWith(DIVERGENCE);
    const attach = vi.fn();
    const own: StepWarning = { code: 'PXE-117', message: 'the live OS did not reach the bridge' };

    await withIdentityWarnings(ledger, context(attach), async (stepCtx) => {
      stepCtx.attachWarning?.(own);
      return {};
    });

    expect(attach.mock.calls).toEqual([[own]]);
    expect(ledger.take('job-1')).toEqual([]);
  });

  it('drains the job when the step throws', async () => {
    const ledger = ledgerWith(DIVERGENCE);

    await expect(
      withIdentityWarnings(ledger, context(), async () => {
        throw new Error('step failed');
      }),
    ).rejects.toThrow('step failed');
    expect(ledger.take('job-1')).toEqual([]);
  });

  it('runs on a context without attachWarning', async () => {
    const ledger = ledgerWith(DIVERGENCE);

    await expect(
      withIdentityWarnings(ledger, { ...context(), attachWarning: undefined }, async () => ({ success: true })),
    ).resolves.toEqual({ success: true });
    expect(ledger.take('job-1')).toEqual([]);
  });

  it('never attaches through NO_IDENTITY_WARNINGS', async () => {
    const attach = vi.fn();

    await withIdentityWarnings(NO_IDENTITY_WARNINGS, context(attach), async () => ({ bios_params: {} }));

    expect(attach).not.toHaveBeenCalled();
  });
});
