import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { clearSagaRegistry, listSagaDefs, registerSagaDef, SagaRegistryService } from '../saga-registry';
import type { SagaDef } from '../saga.types';

import { BUILTIN_SAGAS, POWER_ON_SAGA } from './builtin-sagas.fixture';
import { stubSagaStep } from './stub-saga-steps';

const ZCTRL_SRC = resolve(__dirname, '..', '..');

function moduleFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__test__' ? [] : moduleFiles(path);
    return entry.name.endsWith('.module.ts') ? [path] : [];
  });
}

describe('saga-registry single-path contract', () => {
  beforeEach(() => {
    clearSagaRegistry();
  });

  it('registers every builtin saga def exactly once', () => {
    for (const saga of BUILTIN_SAGAS) {
      registerSagaDef(saga);
    }
    expect(listSagaDefs()).toHaveLength(BUILTIN_SAGAS.length);
    const names = listSagaDefs()
      .map((s) => s.name)
      .sort();
    const expected = BUILTIN_SAGAS.map((s) => s.name).sort();
    expect(names).toEqual(expected);
  });

  it('builds in the fixture every saga a zone controller module registers', () => {
    const registered = moduleFiles(ZCTRL_SRC).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/registerSagaDef\(\s*(build\w+Saga)\(/g)].map((match) => match[1]),
    );
    const fixture = readFileSync(join(__dirname, 'builtin-sagas.fixture.ts'), 'utf8');
    const built = [...fixture.matchAll(/^import \{ (build\w+Saga) \} from /gm)].map((match) => match[1]);

    expect(registered.sort()).toEqual(built.sort());
  });

  it('throws on duplicate registration', () => {
    registerSagaDef(POWER_ON_SAGA);
    expect(() => registerSagaDef(POWER_ON_SAGA)).toThrow(`Saga '${POWER_ON_SAGA.name}' is already registered`);
  });

  it('full registry is reusable across containers — clear, then re-register every one with no throw', () => {
    for (const saga of BUILTIN_SAGAS) {
      registerSagaDef(saga);
    }
    expect(listSagaDefs()).toHaveLength(BUILTIN_SAGAS.length);

    clearSagaRegistry();
    expect(listSagaDefs()).toHaveLength(0);

    expect(() => {
      for (const saga of BUILTIN_SAGAS) {
        registerSagaDef(saga);
      }
    }).not.toThrow();
    expect(listSagaDefs()).toHaveLength(BUILTIN_SAGAS.length);
  });
});

describe('saga-registry recovery rewindTo validation', () => {
  it('every builtin saga recovery rewindTo resolves to a declared step in the same saga', () => {
    for (const saga of BUILTIN_SAGAS) {
      const stepNames = new Set(saga.steps.map((step) => step.name));
      for (const step of saga.steps) {
        for (const recovery of step.recovery ?? []) {
          expect(
            stepNames.has(recovery.rewindTo),
            `${saga.name}.${step.name} rewindTo '${recovery.rewindTo}' does not match any step name`,
          ).toBe(true);
        }
      }
    }
  });

  it('register() throws when a recovery rewindTo matches no declared step', () => {
    const registry = new SagaRegistryService();
    const badSaga: SagaDef = {
      name: 'synthetic_bad_saga',
      payloadSchema: z.object({}),
      steps: [
        { name: 'first', execute: stubSagaStep.execute },
        {
          name: 'second',
          execute: stubSagaStep.execute,
          recovery: [{ rewindTo: 'does_not_exist', description: 'bogus' }],
        },
      ],
    };

    expect(() => registry.register(badSaga)).toThrow(
      "Saga 'synthetic_bad_saga' step 'second' has recovery rewindTo 'does_not_exist' that matches no declared step",
    );
  });
});
