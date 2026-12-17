import { afterAll, afterEach, describe, it, vi } from 'vitest';

import { uninstallFakeClock } from '../../../__test__/fake-clock.js';
import { GoldenBook, goldenDirectory } from '../../../__test__/golden-transcript.js';
import { loadFixtureTranscript } from '../corpus/corpus-tiers.js';
import { CORPUS_STACKS, type CorpusStack, sampleKey } from '../corpus/stacks.js';
import { fakeEndpointsFor, personalityFor } from '../fake/personalities.js';
import { runTeeCell, type TeeCellResult } from './run-tee-cell.js';
import { fixtureSlug, TEE_SCENARIOS, type TeeDirection } from './tee-matrix.js';

vi.mock(import('../../vendor/base/base.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  sleep: (await import('../../../__test__/fake-clock.js')).fakeClockSleep,
}));

const book = new GoldenBook(goldenDirectory('tee-matrix'));
const DIRECTIONS: readonly TeeDirection[] = ['enable', 'disable'];
const baselines = new Map<string, TeeCellResult>();

afterEach(() => {
  vi.restoreAllMocks();
  uninstallFakeClock();
});

afterAll(() => {
  book.finish();
});

async function baselineCell(stack: CorpusStack, direction: TeeDirection): Promise<TeeCellResult> {
  const sample = sampleKey(stack);
  const key = `${sample} ${direction}`;
  const cached = baselines.get(key);
  if (cached) return cached;
  const result = await runTeeCell({
    transcript: loadFixtureTranscript(stack),
    personality: personalityFor(sample),
    endpoints: fakeEndpointsFor(sample),
    knobs: {},
    direction,
  });
  baselines.set(key, result);
  return result;
}

for (const stack of CORPUS_STACKS) {
  const sample = sampleKey(stack);
  for (const direction of DIRECTIONS) {
    describe(`${stack.fixture} tee ${direction}`, () => {
      for (const scenario of TEE_SCENARIOS) {
        it(scenario.id, async () => {
          const name = `${fixtureSlug(stack.fixture)}.${direction}.${scenario.id}`;
          const baseline = await baselineCell(stack, direction);
          if (scenario.id === 'baseline') {
            book.check(name, baseline.transcript);
            return;
          }
          const context = {
            transcript: loadFixtureTranscript(stack),
            endpoints: fakeEndpointsFor(sample),
            baselineWrites: baseline.writes,
            enableWrites: (await baselineCell(stack, 'enable')).writes,
          };
          if (!scenario.applies(context)) return;
          const result = await runTeeCell({
            transcript: scenario.transcript(context),
            personality: personalityFor(sample),
            endpoints: context.endpoints,
            knobs: scenario.knobs,
            direction,
          });
          book.check(name, result.transcript);
        }, 120_000);
      }
    });
  }
}
