import { computerSystemSchema, managerSchema, serviceRootSchema } from '@repo/redfish-identity';
import { describe, expect, it } from 'vitest';

import { transcriptPath } from './corpus-config.js';
import { corpusResolution } from './describe-corpus.js';
import { CORPUS_STACKS } from './stacks.js';
import { Transcript } from './transcript.js';

function sampleFiles(samplesDir: string): string[] {
  return CORPUS_STACKS.map((stack) => transcriptPath(samplesDir, stack.vendor, stack.controller, stack.model));
}

const resolution = corpusResolution();
const samplesDir = resolution.status === 'present' ? resolution.samplesDir : null;

describe.skipIf(samplesDir === null)('documents over the full off-repo corpus', () => {
  it('parses every service root, system and manager document', async () => {
    const parsed = { serviceRoot: 0, system: 0, manager: 0 };
    for (const file of sampleFiles(samplesDir ?? '')) {
      const transcript = await Transcript.load(file);
      for (const endpoint of transcript.endpoints()) {
        const document = transcript.document(endpoint);
        if (document === undefined || 'error' in document) continue;
        if (/^\/redfish\/v1\/?$/.test(endpoint) && serviceRootSchema.safeParse(document).success)
          parsed.serviceRoot += 1;
        if (/^\/redfish\/v1\/Systems\/[^/]+\/?$/.test(endpoint) && computerSystemSchema.safeParse(document).success) {
          parsed.system += 1;
        }
        if (/^\/redfish\/v1\/Managers\/[^/]+\/?$/.test(endpoint) && managerSchema.safeParse(document).success) {
          parsed.manager += 1;
        }
      }
    }
    expect(parsed).toEqual({ serviceRoot: 29, system: 24, manager: 20 });
  });
});
