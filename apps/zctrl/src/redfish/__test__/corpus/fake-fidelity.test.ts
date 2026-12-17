import { isRecord } from '@repo/utils';
import { describe, expect, it } from 'vitest';

import { FakeClock } from '../../../__test__/fake-clock.js';
import type { JsonRecord } from '../../vendor/base/base.js';
import { FAKE_CAPABILITIES } from '../fake/capabilities.js';
import { type FakeEndpoints, FakeRedfishBmc, type FakeResponse } from '../fake/fake-redfish-bmc.js';
import { statusForErrorBody } from '../fake/message-status.js';
import {
  fakeEndpointsFor,
  personalityFor,
  SAMPLE_PERSONALITIES,
  type SettingsSemantics,
  X14_PERSONALITY,
} from '../fake/personalities.js';
import { loadFixture, transcriptFromFixture } from './corpus-document.js';
import { describeFixtures, fixturePin } from './corpus-tiers.js';
import { CORPUS_STACKS, sampleKey } from './stacks.js';
import type { Transcript } from './transcript.js';

const PROVENANCES: readonly string[] = ['hardwareTranscript', 'vendorDoc', 'assumed'];
const RESOURCE_KEYS: ReadonlySet<string> = new Set([
  'Id',
  'Name',
  'Description',
  'AttributeRegistry',
  'Actions',
  'Links',
  'links',
  'SettingsResult',
  'Oem',
]);

function observedSettingsSemantics(transcript: Transcript, endpoints: FakeEndpoints): readonly SettingsSemantics[] {
  const bios = endpoints.bios === '' ? undefined : transcript.document(endpoints.bios);
  if (bios === undefined) return ['biosAbsent'];
  if ('error' in bios) return ['licenseGated'];
  const reference = bios['@Redfish.Settings'];
  if (isRecord(reference) && !isRecord(reference['SettingsObject'])) return ['settingsWithoutObject'];
  const settings = endpoints.settings === '' ? undefined : transcript.document(endpoints.settings);
  if (settings === undefined) return ['noSettingsObject'];
  const scheduled = settings['Attributes'];
  const live = bios['Attributes'];
  if (isRecord(scheduled)) {
    if (Object.keys(scheduled).length === 0) return ['delta', 'emptyUntilWrite'];
    return isRecord(live) && Object.keys(live).every((key) => key in scheduled) ? ['fullEcho'] : ['delta'];
  }
  if (isRecord(live)) return ['emptyUntilWrite'];
  const liveKeys = Object.keys(bios).filter((key) => !key.startsWith('@') && !RESOURCE_KEYS.has(key));
  return liveKeys.length > 0 && liveKeys.every((key) => key in settings) ? ['fullEcho'] : ['delta', 'emptyUntilWrite'];
}

function expectServedUnchanged(response: FakeResponse, stored: JsonRecord): void {
  const page = stored['unknown'] ?? stored['xml'];
  if (Object.keys(stored).length === 1 && typeof page === 'string') {
    expect([response.status, response.text]).toEqual([500, page]);
    return;
  }
  expect(response.status).toBe('error' in stored ? statusForErrorBody(stored) : 200);
  expect(JSON.parse(response.text)).toEqual(stored);
}

describeFixtures('FakeRedfishBmc fidelity over the committed fixtures', () => {
  for (const stack of CORPUS_STACKS) {
    const sample = sampleKey(stack);

    describe(stack.fixture, () => {
      it('serves every fixture document unchanged and answers an unknown GET with 404', () => {
        const fixture = loadFixture(fixturePin(stack));
        const fake = new FakeRedfishBmc(transcriptFromFixture(fixture), personalityFor(sample), fakeEndpointsFor(sample), new FakeClock());
        for (const document of fixture.documents) {
          expectServedUnchanged(fake.handle({ method: 'GET', path: document.uri, ifMatch: null, contentType: null, body: null }), document.body);
        }

        expect(fake.handle({ method: 'GET', path: '/redfish/v1/NotInThisFixture', ifMatch: null, contentType: null, body: null }).status).toBe(404);
        expect(fake.missed).toEqual(['/redfish/v1/NotInThisFixture']);
      });

      it('registers the settings semantics its tree shows', () => {
        const transcript = transcriptFromFixture(loadFixture(fixturePin(stack)));

        expect(observedSettingsSemantics(transcript, fakeEndpointsFor(sample))).toContain(personalityFor(sample).settingsSemantics.value);
      });
    });
  }

  it('registers one personality per corpus sample', () => {
    expect(Object.keys(SAMPLE_PERSONALITIES).sort()).toEqual(CORPUS_STACKS.map((stack) => sampleKey(stack)).sort());
  });

  it('tags every personality field with a provenance and a reference', () => {
    for (const personality of [...Object.values(SAMPLE_PERSONALITIES), X14_PERSONALITY]) {
      for (const field of Object.values(personality)) {
        expect(PROVENANCES).toContain(field.provenance);
        expect(field.ref).not.toBe('');
      }
    }
  });

  it('names a provenance for every fake capability', () => {
    for (const capability of FAKE_CAPABILITIES) {
      expect(PROVENANCES).toContain(capability.provenance);
    }
  });
});
