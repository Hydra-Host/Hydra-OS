import { afterEach, expect, it, vi } from 'vitest';

import { uninstallFakeClock } from '../../../__test__/fake-clock.js';
import { AmiVendorProfile } from '../../vendor/ami/index.js';
import { resolveVendorProfile } from '../../vendor/base/registry.js';
import { RedfishTeeHandler } from '../../vendor/base/tee.js';
import { resolveSupermicroTee } from '../../vendor/supermicro/tee-attributes.js';
import { describeFixtures, loadFixtureTranscript } from '../corpus/corpus-tiers.js';
import { corpusStack } from '../corpus/stacks.js';
import type { Transcript } from '../corpus/transcript.js';
import type { FakeKnobs } from '../fake/fake-redfish-bmc.js';
import { fakeEndpointsFor, personalityFor } from '../fake/personalities.js';
import { ROUTING_MUTANTS } from './routing-mutants.js';
import { type GoldenBmc, goldenBmc, goldenDevice } from './run-tee-cell.js';
import { biosWrites } from './tee-matrix.js';

vi.mock(import('../../vendor/base/base.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  sleep: (await import('../../../__test__/fake-clock.js')).fakeClockSleep,
}));

async function discovered(
  sample: string,
  knobs: FakeKnobs = {},
  transcript: Transcript = loadFixtureTranscript(corpusStack(sample)),
): Promise<{ readonly bmc: GoldenBmc; readonly handler: RedfishTeeHandler }> {
  const bmc = goldenBmc(transcript, personalityFor(sample), fakeEndpointsFor(sample), knobs);
  const handler = new RedfishTeeHandler(goldenDevice(), 'golden-job', bmc.fake.requester);
  await handler.discover();
  return { bmc, handler };
}

function patchedKeys(bmc: GoldenBmc): string[] {
  return biosWrites(bmc.tape.entries, bmc.fake.endpoints.settings).map((write) => write.key);
}

function reasons(entries: readonly { readonly id: string; readonly reason: string }[]): string[][] {
  return entries.map((entry) => [entry.id, entry.reason]);
}

afterEach(() => {
  vi.restoreAllMocks();
  uninstallFakeClock();
});

describeFixtures('known-wrong behavior recorded on master', () => {
  it('routes the FRU-blank Aivres board to the AMI profile', async () => {
    const { handler } = await discovered('ami/openbmc/intel');

    expect(handler.device.tag()).toBe('ami.openbmc.intel');
    expect(resolveVendorProfile(handler.device.tag())).toBeInstanceOf(AmiVendorProfile);
  });

  it('refuses the X13 2.6a TEE enable before any write on the PA-limit value and the hidden TME-MT', async () => {
    const { bmc, handler } = await discovered('supermicro/aspeed/sys-421ge-nbrt');
    const resolution = resolveSupermicroTee(handler.device, 'enable');

    expect(reasons(resolution.failures)).toEqual([
      ['limitPa', 'value-not-in-vocabulary'],
      ['tmeMt', 'hidden'],
    ]);
    expect(await handler.setTee(true)).toBe(false);
    expect(patchedKeys(bmc)).toEqual([]);
  });

  it('refuses the X13 2.5a TEE enable on the hidden TME-MT and skips the absent PA limit', async () => {
    const { bmc, handler } = await discovered('supermicro/aspeed/sys-821ge-tnhr');
    const resolution = resolveSupermicroTee(handler.device, 'enable');

    expect(reasons(resolution.failures)).toEqual([['tmeMt', 'hidden']]);
    expect(reasons(resolution.skipped)).toEqual([
      ['limitPa', 'absent'],
      ['tmeBypass', 'hidden'],
    ]);
    expect(await handler.setTee(true)).toBe(false);
    expect(patchedKeys(bmc)).toEqual([]);
  });

  it('refuses the X13 2.6a TEE disable from TEE-off with zero stages on the PA-limit value', async () => {
    const { bmc, handler } = await discovered('supermicro/aspeed/sys-421ge-nbrt');
    const resolution = resolveSupermicroTee(handler.device, 'disable');

    expect(resolution.stages).toEqual([]);
    expect(reasons(resolution.failures)).toEqual([['limitPa', 'value-not-in-vocabulary']]);
    expect(await handler.setTee(false)).toBe(false);
    expect(patchedKeys(bmc)).toEqual([]);
  });

  it('leaves EnableTdx, EnableTdxSeamldr and IntelSgx unwritten on the first Dell TEE pass and reports success on both skip paths', async () => {
    const { bmc, handler } = await discovered('dell/idrac9/r760xa');
    const applied = await handler.setTee(true);
    const keys = patchedKeys(bmc);
    const verifier = new RedfishTeeHandler(goldenDevice(), 'golden-job', bmc.fake.requester);
    await verifier.discover();
    const verified = await verifier.verifyTee();
    uninstallFakeClock();
    const refused = await discovered('dell/idrac9/r760xa', { patchReplies: ['readOnlyDependent'] });
    const appliedThroughRefusal = await refused.handler.setTee(true);

    expect(applied).toBe(true);
    for (const key of ['EnableTdx', 'EnableTdxSeamldr', 'IntelSgx']) expect(keys).not.toContain(key);
    expect(verified.missing.map((entry) => entry.key)).toContain('EnableTdx');
    expect(appliedThroughRefusal).toBe(true);
  });

  it('runs the AMD SKUs down the Intel TEE paths', async () => {
    const sr675Enable = await discovered('lenovo/xcc3/sr675');
    const sr675Enabled = await sr675Enable.handler.setTee(true);
    const sr675Disable = await discovered('lenovo/xcc3/sr675');
    const sr675Disabled = await sr675Disable.handler.setTee(false);
    const r7615Enable = await discovered('dell/idrac9/r7615');
    const r7615Enabled = await r7615Enable.handler.setTee(true);
    const r7615Disable = await discovered('dell/idrac9/r7615');
    const r7615Disabled = await r7615Disable.handler.setTee(false);

    expect([sr675Enabled, sr675Disabled, r7615Enabled, r7615Disabled]).toEqual([false, false, false, false]);
    expect(patchedKeys(sr675Enable.bmc)).toEqual(['Processors_APICMode']);
    expect(patchedKeys(sr675Disable.bmc)).toEqual([]);
    expect(patchedKeys(r7615Enable.bmc)).toEqual([]);
    expect(patchedKeys(r7615Disable.bmc)).toEqual([]);
  });

  it('reports verify ok:true with checked:false on AMI, Cisco and HP', async () => {
    for (const sample of ['ami/bmc/38810600', 'ami/bmc/41062141930', 'ami/bmc/514222860', 'ami/openbmc/intel', 'cisco/cbmc/cai-845a-m8', 'hp/ilo4/dl360']) {
      const { handler } = await discovered(sample);

      expect(await handler.verifyTee()).toEqual({ ok: true, checked: false, missing: [], reason: 'unmodeled' });
      uninstallFakeClock();
    }
  });

  it("reports verifyTee 'bmc-unreachable' on four reachable Supermicro BMCs", async () => {
    for (const sample of ['supermicro/aspeed/superserver', 'supermicro/aspeed/sys-2029tp-hc1r', 'supermicro/aspeed/sys-4029gp-trt2', 'supermicro/openbmc/r12spd']) {
      const { bmc, handler } = await discovered(sample);

      expect(bmc.fake.session.queried.length).toBeGreaterThan(0);
      expect(await handler.verifyTee()).toEqual({ ok: false, checked: false, missing: [], reason: 'bmc-unreachable' });
      uninstallFakeClock();
    }
  });

  it('discovers an empty BIOS write target on all three AMI MegaRAC', async () => {
    for (const sample of ['ami/bmc/38810600', 'ami/bmc/41062141930', 'ami/bmc/514222860']) {
      const { handler } = await discovered(sample);

      expect(handler.device.biosPatchEndpoint).toBe('');
      uninstallFakeClock();
    }
  });

  it('reports iLO4 pending params that are metadata keys', async () => {
    const { handler } = await discovered('hp/ilo4/dl360');

    expect(Object.keys(handler.device.biosPendingParams).sort()).toEqual(['Description', 'Name', 'links']);
  });

  it('passes the Lenovo reboot loop with LastResetTime absent', async () => {
    const { bmc, handler } = await discovered('lenovo/xcc3/sr780a');
    handler.device.rebootNeeded = true;
    bmc.tape.phase('reboot');
    await handler.reboot();
    const requests = bmc.tape.entries.flatMap((entry) =>
      entry.kind === 'request' && entry.phase === 'reboot' ? [`${entry.method} ${entry.path}`] : [],
    );

    expect(handler.device.rebootNeeded).toBe(false);
    expect(requests).toEqual(['POST /redfish/v1/Systems/1/Actions/ComputerSystem.Reset', 'GET /redfish/v1/Systems/1']);
  });

  it("keeps today's profile for the routing mutants that shadow routing moves", async () => {
    for (const mutant of ROUTING_MUTANTS) {
      const { handler } = await discovered(mutant.sample, {}, mutant.mutate(loadFixtureTranscript(corpusStack(mutant.sample))));

      expect([mutant.id, resolveVendorProfile(handler.device.tag()).constructor.name]).toEqual([mutant.id, mutant.profile]);
      uninstallFakeClock();
    }
  });
});
