import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { uninstallFakeClock } from '../../../../__test__/fake-clock';
import { GoldenBook, goldenDirectory } from '../../../../__test__/golden-transcript';
import { settle } from '../../../../redfish/__test__/corpus/corpus-probes';
import { loadFixtureTranscript } from '../../../../redfish/__test__/corpus/corpus-tiers';
import { corpusStack } from '../../../../redfish/__test__/corpus/stacks';
import { fakeEndpointsFor, personalityFor } from '../../../../redfish/__test__/fake/personalities';
import { goldenBmc } from '../../../../redfish/__test__/golden/run-tee-cell';
import { AmiVendorProfile } from '../../../../redfish/vendor/ami/index';
import { BaseVendorProfile } from '../../../../redfish/vendor/base/vendor-profile';
import type { SagaContext } from '../../../../saga-framework/saga.types';
import { clearZoneCrypto, installZoneCrypto, sealedCredPayload } from '../../../steps/__test__/sealed-bmc.testutil';
import { DisableOsBootStep } from '../disable-os-boot.step';
import { tapedRedfishOps } from './fake-redfish-ops.testutil';

vi.mock(import('../../../../redfish/vendor/base/base.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  sleep: (await import('../../../../__test__/fake-clock.js')).fakeClockSleep,
}));

const book = new GoldenBook(goldenDirectory('disable-os-boot'));
const DELL = 'dell/idrac9/r760xa';
const AMI = 'ami/bmc/38810600';

function ctx(): SagaContext {
  return {
    planId: 'disable-os-boot-golden',
    stepName: 'disable_os_boot',
    deviceId: 'golden-device',
    payload: sealedCredPayload({ bmcIp: '198.18.0.10', user: 'golden', pass: 'golden' }),
    jobId: 'golden-job',
    attempt: 0,
    metadata: {},
    stepResults: {},
  };
}

beforeEach(() => {
  installZoneCrypto();
});

afterEach(() => {
  clearZoneCrypto();
  vi.restoreAllMocks();
  uninstallFakeClock();
});

afterAll(() => {
  book.finish();
});

describe('disable_os_boot step goldens', () => {
  it('runs reliableBoot and keeps the settings pending with no error when iDRAC refuses the config job', async () => {
    const bmc = goldenBmc(loadFixtureTranscript(corpusStack(DELL)), personalityFor(DELL), fakeEndpointsFor(DELL), {
      dellJobAccepts: false,
    });
    const vendorDisable = vi.spyOn(BaseVendorProfile.prototype, 'disableOsBootOptions');
    const settled = await settle(() => new DisableOsBootStep(tapedRedfishOps(bmc.fake.requester, bmc.tape)).execute(ctx()));
    book.check(
      'disable-os-boot.idrac9-job-refused',
      bmc.tape.transcript(['disable-os-boot'], { outcome: { settled, resets: bmc.fake.resets }, missed: bmc.fake.missed }),
    );

    expect(settled).toEqual({ ok: true, value: { success: true } });
    expect(bmc.fake.resets).toBe(0);
    expect(vendorDisable).not.toHaveBeenCalled();
  }, 120_000);

  it('never reaches the AMI disableOsBootOptions, which has no production caller', async () => {
    const bmc = goldenBmc(loadFixtureTranscript(corpusStack(AMI)), personalityFor(AMI), fakeEndpointsFor(AMI));
    const amiDisable = vi.spyOn(AmiVendorProfile.prototype, 'disableOsBootOptions');
    const settled = await settle(() => new DisableOsBootStep(tapedRedfishOps(bmc.fake.requester, bmc.tape)).execute(ctx()));
    book.check(
      'disable-os-boot.ami-megarac-reliable-boot',
      bmc.tape.transcript(['disable-os-boot'], { outcome: { settled, resets: bmc.fake.resets }, missed: bmc.fake.missed }),
    );

    expect(settled).toEqual({ ok: true, value: { success: true } });
    expect(amiDisable).not.toHaveBeenCalled();
  }, 120_000);
});
