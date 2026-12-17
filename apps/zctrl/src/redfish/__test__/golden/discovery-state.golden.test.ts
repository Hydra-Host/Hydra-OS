import { createHash } from 'node:crypto';

import { isRecord } from '@repo/utils';
import { afterAll, afterEach, describe, it, vi } from 'vitest';

import { uninstallFakeClock } from '../../../__test__/fake-clock.js';
import { GoldenBook, goldenDirectory } from '../../../__test__/golden-transcript.js';
import { stableStringify } from '../../../__test__/load-corpus.js';
import type { RedfishDevice } from '../../vendor/base/base.js';
import { resolveVendorProfile } from '../../vendor/base/registry.js';
import { RedfishTeeHandler } from '../../vendor/base/tee.js';
import { resolveSupermicroTee } from '../../vendor/supermicro/tee-attributes.js';
import { settle } from '../corpus/corpus-probes.js';
import { loadFixtureTranscript } from '../corpus/corpus-tiers.js';
import { CORPUS_STACKS, corpusStack, sampleKey } from '../corpus/stacks.js';
import type { Transcript } from '../corpus/transcript.js';
import { fakeEndpointsFor, personalityFor } from '../fake/personalities.js';
import { ROUTING_MUTANTS } from './routing-mutants.js';
import { goldenBmc, goldenDevice } from './run-tee-cell.js';
import { fixtureSlug } from './tee-matrix.js';

vi.mock(import('../../vendor/base/base.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  sleep: (await import('../../../__test__/fake-clock.js')).fakeClockSleep,
}));

const book = new GoldenBook(goldenDirectory('discovery'));

function digest(value: unknown): { readonly entries: number; readonly sha256: string } {
  return {
    entries: isRecord(value) ? Object.keys(value).length : 0,
    sha256: createHash('sha256').update(stableStringify(value)).digest('hex'),
  };
}

function deviceState(device: RedfishDevice): Record<string, unknown> {
  const tag = device.tag();
  return {
    tag,
    profile: resolveVendorProfile(tag).constructor.name,
    vendor: device.vendor,
    controller: device.controller,
    model: device.model,
    modelFull: device.modelFull,
    bootState: device.bootState,
    bootOptions: device.bootOptions,
    accountserviceEndpoint: device.accountserviceEndpoint,
    chassisEndpoint: device.chassisEndpoint,
    jobserviceEndpoint: device.jobserviceEndpoint,
    managerEndpoint: device.managerEndpoint,
    networkEndpoint: device.networkEndpoint,
    rebootEndpoint: device.rebootEndpoint,
    redfishEndpoint: device.redfishEndpoint,
    registriesEndpoint: device.registriesEndpoint,
    securebootEndpoint: device.securebootEndpoint,
    storageEndpoint: device.storageEndpoint,
    systemEndpoint: device.systemEndpoint,
    biosGetEndpoint: device.biosGetEndpoint,
    biosPatchEndpoint: device.biosPatchEndpoint,
    biosParams: digest(device.biosParams),
    biosPendingParams: device.biosPendingParams,
    rebootNeeded: device.rebootNeeded,
    lastHostResetAt: device.lastHostResetAt,
    registry: digest(device.registry),
    displayNameToAttr: digest(device.displayNameToAttr ?? {}),
    dellLcServiceEndpoint: device.dellLcServiceEndpoint ?? null,
    jobsByState:
      device.jobsByState === undefined
        ? null
        : Object.fromEntries(Object.entries(device.jobsByState).map(([state, jobs]) => [state, jobs.length])),
  };
}

async function discover(sample: string, transcript: Transcript) {
  const bmc = goldenBmc(transcript, personalityFor(sample), fakeEndpointsFor(sample));
  const handler = new RedfishTeeHandler(goldenDevice(), 'golden-job', bmc.fake.requester);
  const discovered = await settle(() => handler.discover());
  return { bmc, handler, discovered };
}

afterEach(() => {
  vi.restoreAllMocks();
  uninstallFakeClock();
});

afterAll(() => {
  book.finish();
});

describe('discover() state, verifyTee check lists and routing on master', () => {
  for (const stack of CORPUS_STACKS) {
    const sample = sampleKey(stack);

    it(`${stack.fixture} discover state and read set`, async () => {
      const { bmc, handler, discovered } = await discover(sample, loadFixtureTranscript(stack));
      book.check(`${fixtureSlug(stack.fixture)}.discover`, {
        entries: [deviceState(handler.device)],
        discovered,
        reads: [...bmc.fake.session.queried],
        missed: bmc.fake.missed,
      });
    });

    it(`${stack.fixture} verifyTee check list`, async () => {
      const { handler } = await discover(sample, loadFixtureTranscript(stack));
      const checks = vi.spyOn(handler, 'verifyBiosSettings');
      const verified = await settle(() => handler.verifyTee());
      book.check(`${fixtureSlug(stack.fixture)}.verify-checks`, {
        entries: checks.mock.calls.map(([list]) => list),
        verified,
      });
    });

    if (stack.fixture.startsWith('supermicro')) {
      it(`${stack.fixture} supermicro tee resolution`, async () => {
        const { handler } = await discover(sample, loadFixtureTranscript(stack));
        book.check(`${fixtureSlug(stack.fixture)}.supermicro-resolution`, {
          entries: [resolveSupermicroTee(handler.device, 'enable'), resolveSupermicroTee(handler.device, 'disable')],
        });
      });
    }
  }

  it('routes every fixture and mutant to the profile today picks', async () => {
    const rows: Record<string, unknown>[] = [];
    for (const stack of CORPUS_STACKS) {
      const { handler } = await discover(sampleKey(stack), loadFixtureTranscript(stack));
      rows.push({ fixture: stack.fixture, tag: handler.device.tag(), profile: resolveVendorProfile(handler.device.tag()).constructor.name });
      uninstallFakeClock();
    }
    for (const mutant of ROUTING_MUTANTS) {
      const { handler } = await discover(mutant.sample, mutant.mutate(loadFixtureTranscript(corpusStack(mutant.sample))));
      rows.push({ mutant: mutant.id, tag: handler.device.tag(), profile: resolveVendorProfile(handler.device.tag()).constructor.name });
      uninstallFakeClock();
    }
    book.check('routing-parity', { entries: rows });
  });
});
