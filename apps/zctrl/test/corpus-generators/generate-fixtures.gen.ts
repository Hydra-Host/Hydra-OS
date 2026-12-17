import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { gunzipText, gzipText } from '../../src/__test__/load-corpus';
import { resolveCorpus } from '../../src/redfish/__test__/corpus/corpus-config';
import { fixturePath, type FixturePin } from '../../src/redfish/__test__/corpus/corpus-document';
import { readRedactionKey, Redactor } from '../../src/redfish/__test__/corpus/redaction';
import { CORPUS_STACKS } from '../../src/redfish/__test__/corpus/stacks';
import { finishFixture, type PreparedFixture, prepareFixture, renderFixtureIndex } from './minimize';

vi.mock(import('../../src/redfish/vendor/base/base.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  sleep: () => Promise.resolve(),
}));

const generatorEnvSchema = z.object({
  REDFISH_REDACTION_KEY_FILE: z.string().min(1, 'REDFISH_REDACTION_KEY_FILE must name the off-repo redaction key file'),
});

const FIXTURE_INDEX = resolve(__dirname, '..', '..', 'src', 'redfish', '__test__', 'corpus', 'fixture-index.ts');

function holdsText(target: string, text: string): boolean {
  return existsSync(target) && gunzipText(readFileSync(target)) === text;
}

describe('redfish corpus fixtures', () => {
  it('writes every minimized, redacted fixture and its pin', async () => {
    const { REDFISH_REDACTION_KEY_FILE } = generatorEnvSchema.parse(process.env);
    const redactor = new Redactor(readRedactionKey(REDFISH_REDACTION_KEY_FILE));
    const corpus = resolveCorpus();
    if (corpus.status === 'absent')
      throw new Error('set REDFISH_CORPUS_DIR to the off-repo corpus before generating fixtures');
    const prepared: PreparedFixture[] = [];
    for (const stack of CORPUS_STACKS) prepared.push(await prepareFixture(stack, corpus.samplesDir));
    redactor.collect(prepared.flatMap((fixture) => fixture.documents));
    const texts = new Map<string, string>();
    const pins: FixturePin[] = [];
    for (const fixture of prepared) {
      const generated = await finishFixture(fixture, redactor);
      texts.set(fixturePath(fixture.stack.fixture), generated.text);
      pins.push(generated.pin);
    }
    for (const directory of new Set([...texts.keys()].map((target) => dirname(target)))) {
      if (!existsSync(directory)) continue;
      for (const entry of readdirSync(directory)) {
        const stale = resolve(directory, entry);
        if (!texts.has(stale)) rmSync(stale, { recursive: true, force: true });
      }
    }
    for (const [target, text] of texts) {
      if (holdsText(target, text)) continue;
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, gzipText(text));
    }
    writeFileSync(FIXTURE_INDEX, renderFixtureIndex(pins));

    expect(pins).toHaveLength(CORPUS_STACKS.length);
  }, 900_000);
});
