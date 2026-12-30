import fs from 'node:fs';

import { IDENTITY_VECTORS } from '@repo/redfish-identity/testing';
import { BMC_STACK_IDS, type BmcStackId } from '@repo/utils';
import { describe, expect, it } from 'vitest';

import { bmcStackKey, vectorFor } from './bmc-stack-keys.js';
import { fixturePath, fixturesPresent } from './corpus-document.js';
import { CORPUS_STACKS, sampleKey } from './stacks.js';

type DeclaredGap = { readonly stack: BmcStackId; readonly platformGeneration: string; readonly closedBy: string };

const NO_CAPTURE: Readonly<Partial<Record<BmcStackId, string>>> = {};

const DECLARED_GAPS: readonly DeclaredGap[] = [
  { stack: 'supermicro', platformGeneration: 'X14', closedBy: 'H1 and H2' },
];

const CAPTURED_STACKS = BMC_STACK_IDS.filter((stack) => stack !== 'unknown');
const ROWS = CORPUS_STACKS.map((entry) => ({ entry, key: bmcStackKey(entry) }));

function corpusStacks(): readonly BmcStackId[] {
  return CORPUS_STACKS.map((entry) => vectorFor(entry).expected.stack);
}

describe('BmcStackId coverage', () => {
  it.each(CAPTURED_STACKS)('%s has a corpus system or a declared no-capture reason', (stack) => {
    expect(corpusStacks().includes(stack) || NO_CAPTURE[stack] !== undefined).toBe(true);
  });

  it.skipIf(!fixturesPresent()).each(CAPTURED_STACKS.filter((stack) => NO_CAPTURE[stack] === undefined))(
    '%s has a committed fixture',
    (stack) => {
      const files = CORPUS_STACKS.filter((entry) => vectorFor(entry).expected.stack === stack).map((entry) =>
        fixturePath(entry.fixture),
      );

      expect(files.length).toBeGreaterThan(0);
      expect(files.filter((file) => !fs.existsSync(file))).toEqual([]);
    },
  );

  it('declares no no-capture reason for a stack the corpus covers', () => {
    expect(Object.keys(NO_CAPTURE).filter((stack) => corpusStacks().some((covered) => covered === stack))).toEqual([]);
  });

  it.for(ROWS)('$key sits in the fixture directory of the stack its identity resolves', ({ entry, key }) => {
    expect(key.split('/')[0]).toBe(vectorFor(entry).expected.stack);
  });

  it('keys every corpus system once and gives each one an identity vector', () => {
    expect(new Set(ROWS.map(({ key }) => key)).size).toBe(CORPUS_STACKS.length);
    expect(CORPUS_STACKS.map(sampleKey).sort()).toEqual(IDENTITY_VECTORS.map((vector) => vector.sample).sort());
  });

  it('keeps X14 a declared gap while no corpus system resolves it', () => {
    expect(DECLARED_GAPS).toContainEqual({ stack: 'supermicro', platformGeneration: 'X14', closedBy: 'H1 and H2' });
    expect(IDENTITY_VECTORS.filter((vector) => vector.expected.platformGeneration === 'X14')).toEqual([]);
  });
});
