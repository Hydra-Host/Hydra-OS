import { isRecord } from '@repo/utils';
import { expect, it } from 'vitest';

import { CORPUS_PROBES } from './corpus-probes.js';
import { describeFixtures, loadFixtureTranscript } from './corpus-tiers.js';
import { corpusStack } from './stacks.js';
import type { TranscriptWrite } from './transcript.js';

function patchedBiosKeys(writes: readonly TranscriptWrite[]): string[] {
  return writes.flatMap((write) => {
    const attributes = write.payload['Attributes'];
    return write.method === 'PATCH' && isRecord(attributes) ? Object.keys(attributes) : [];
  });
}

describeFixtures('corpus probes', () => {
  it.each(['lenovo/xcc3/sr675', 'lenovo/xcc3/sr680a', 'lenovo/xcc3/sr780a'])(
    'record the bios keys that the enable-tee stage writes patch on %s',
    async (sample) => {
      const probe = CORPUS_PROBES.find((candidate) => candidate.id === 'enable-tee');
      if (probe === undefined) throw new Error('no enable-tee probe');

      const run = await probe.run(loadFixtureTranscript(corpusStack(sample)));
      const patched = patchedBiosKeys(run.session.writes);

      expect(patched).not.toEqual([]);
      expect(run.requestedKeys).toEqual(expect.arrayContaining(patched));
    },
  );
});
