import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { decodeModelFileName } from './corpus-config.js';
import { corpusResolution } from './describe-corpus.js';
import { CORPUS_EXPECTATIONS, undeclaredStacks } from './expectations.js';
import { CORPUS_STACKS, FIXTURE_NAME, sampleKey } from './stacks.js';

const resolution = corpusResolution();
const samplesDir = resolution.status === 'present' ? resolution.samplesDir : '';

function onDiskTranscripts(root: string): string[] {
  const found: string[] = [];
  for (const vendor of fs.readdirSync(root)) {
    for (const controller of fs.readdirSync(path.join(root, vendor))) {
      for (const file of fs.readdirSync(path.join(root, vendor, controller))) {
        if (file.endsWith('.json')) found.push(`${vendor}/${controller}/${decodeModelFileName(file.slice(0, -5))}`);
      }
    }
  }
  return found.sort();
}

describe('corpus coverage', () => {
  it('declares 20 transcripts and 17 sidecars', () => {
    expect(CORPUS_STACKS.length).toBe(20);
    expect(CORPUS_STACKS.filter((stack) => stack.sidecar).length).toBe(17);
    expect(CORPUS_STACKS.filter((stack) => !stack.sidecar).length).toBe(3);
  });

  it('gives every declared transcript an expectation record', () => {
    expect(undeclaredStacks()).toEqual([]);
    expect(CORPUS_EXPECTATIONS.length).toBe(CORPUS_STACKS.length);
  });

  it('names every fixture once, by stack and model with its firmware versions', () => {
    const names = CORPUS_STACKS.map((stack) => stack.fixture);

    expect(names.filter((name) => !FIXTURE_NAME.test(name))).toEqual([]);
    expect(new Set(names).size).toBe(names.length);
  });

  it('budgets 187 discovery GETs across the corpus', () => {
    expect(CORPUS_EXPECTATIONS.reduce((sum, expectation) => sum + expectation.discoveryGets, 0)).toBe(187);
  });

  it.skipIf(samplesDir === '')('matches the transcripts on disk', () => {
    expect(onDiskTranscripts(samplesDir)).toEqual(CORPUS_STACKS.map((stack) => sampleKey(stack)).sort());
  });
});
