import { describe, it } from 'vitest';

import { type CorpusResolution, resolveCorpus, transcriptPath } from './corpus-config.js';
import { Transcript } from './transcript.js';

export type TranscriptLoader = (vendor: string, controller: string, model: string) => Promise<Transcript>;

let cached: CorpusResolution | undefined;

export function corpusResolution(): CorpusResolution {
  cached ??= resolveCorpus();
  return cached;
}

export function describeCorpus(stackId: string, body: (load: TranscriptLoader) => void): void {
  const resolution = corpusResolution();
  if (resolution.status === 'absent') {
    describe.skip(stackId, () => {
      it('replays the transcript corpus', () => {});
    });
    return;
  }
  const samplesDir = resolution.samplesDir;
  describe(stackId, () => {
    body((vendor, controller, model) => Transcript.load(transcriptPath(samplesDir, vendor, controller, model)));
  });
}
