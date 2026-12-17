import { describe, expect, it, vi } from 'vitest';

import { corpusResolution, describeCorpus } from '../describe-corpus.js';

vi.stubEnv('REDFISH_CORPUS_DIR', '');
const body = vi.fn();
describeCorpus('probe-stack-absent', body);

describe('describeCorpus given an absent corpus', () => {
  it('reports the corpus as absent', () => {
    expect(corpusResolution()).toEqual({ status: 'absent' });
  });

  it('never invokes the body', () => {
    expect(body).not.toHaveBeenCalled();
  });
});
