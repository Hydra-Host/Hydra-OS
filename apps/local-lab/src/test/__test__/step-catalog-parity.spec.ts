// Proves every step the lab's plan builder offers is one the sim's plan runner registers, read from the
// runner's source (apps/local-sim/tests/ts-e2e/plan/steps.ts), since the two packages do not import each other.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { STEP_CATALOG } from '../test-plan';

const STEPS_SOURCE = readFileSync(join(__dirname, '../../../../local-sim/tests/ts-e2e/plan/steps.ts'), 'utf8');

function registeredStepIds(source: string): string[] {
  return [...source.matchAll(/^register\(defineStep\((\w+)(?:\('([^']+)')?/gm)].map(([, target, factoryId]) => {
    if (factoryId) return factoryId;
    const id = new RegExp(`^const ${target}\\b[^=]*=\\s*\\{\\s*id:\\s*'([^']+)'`, 'm').exec(source)?.[1];
    if (!id) throw new Error(`no id found for registered step ${target}`);
    return id;
  });
}

describe('lab STEP_CATALOG against the sim step registry', () => {
  it('reads the registry', () => {
    expect(registeredStepIds(STEPS_SOURCE)).toEqual(expect.arrayContaining(['provision', 'reprovision', 'end-rental']));
  });

  it('offers only steps the sim registers', () => {
    const registered = new Set(registeredStepIds(STEPS_SOURCE));
    expect(STEP_CATALOG.map((s) => s.id).filter((id) => !registered.has(id))).toEqual([]);
  });
});
