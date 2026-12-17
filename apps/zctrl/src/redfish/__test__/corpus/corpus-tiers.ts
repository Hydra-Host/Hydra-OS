import { describe, it } from 'vitest';

import { type FixturePin, fixturesPresent, loadFixture, transcriptFromFixture } from './corpus-document.js';
import { describeCorpus, type TranscriptLoader } from './describe-corpus.js';
import { FIXTURE_PINS } from './fixture-index.js';
import { type CorpusStack, corpusStack } from './stacks.js';
import type { Transcript } from './transcript.js';

export type CorpusTier = 'fixtures' | 'corpus';

const transcripts = new Map<string, Transcript>();

export function fixturePin(stack: CorpusStack): FixturePin {
  const pin = FIXTURE_PINS.find((candidate) => candidate.name === stack.fixture);
  if (pin === undefined) throw new Error(`no fixture pin for ${stack.fixture}; run pnpm --filter zctrl corpus:fixtures`);
  return pin;
}

export function loadFixtureTranscript(stack: CorpusStack): Transcript {
  const cached = transcripts.get(stack.fixture);
  if (cached !== undefined) return cached;
  const transcript = transcriptFromFixture(loadFixture(fixturePin(stack)));
  transcripts.set(stack.fixture, transcript);
  return transcript;
}

const fixtureLoader: TranscriptLoader = (vendor, controller, model) =>
  Promise.resolve(loadFixtureTranscript(corpusStack(`${vendor}/${controller}/${model}`)));

export function describeFixtures(title: string, body: () => void): void {
  if (!fixturesPresent()) {
    describe.skip(title, () => {
      it('replays the committed fixtures', () => {});
    });
    return;
  }
  describe(title, body);
}

export function describeCorpusTiers(title: string, body: (load: TranscriptLoader, tier: CorpusTier) => void): void {
  describeFixtures(`${title} (tier 1, committed fixtures)`, () => body(fixtureLoader, 'fixtures'));
  describeCorpus(`${title} (tier 2, off-repo corpus)`, (load) => body(load, 'corpus'));
}
