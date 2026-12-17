import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import { corpusResolution, describeCorpus } from '../describe-corpus.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'describe-corpus-present-'));
fs.mkdirSync(path.join(root, 'samples'));
vi.stubEnv('REDFISH_CORPUS_DIR', root);

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const body = vi.fn((load: (vendor: string, controller: string, model: string) => unknown) => {
  it('receives a callable loader', () => {
    expect(typeof load).toBe('function');
  });
});
describeCorpus('probe-stack-present', body);

describe('describeCorpus given a present corpus', () => {
  it('reports the corpus as present', () => {
    expect(corpusResolution()).toEqual({ status: 'present', corpusDir: root, samplesDir: path.join(root, 'samples') });
  });

  it('invokes the body exactly once', () => {
    expect(body).toHaveBeenCalledTimes(1);
  });
});
