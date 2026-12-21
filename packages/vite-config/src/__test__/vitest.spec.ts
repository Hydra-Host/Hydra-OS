// proves the report settings, the unit and scripts projects, the frontend timeouts (and the copy of them in
// packages/ui, which imports no workspace package) and the list of retried tests.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  collectRetried,
  FRONTEND_ASYNC_UTIL_TIMEOUT_MS,
  FRONTEND_TEST_TIMEOUT_MS,
  junitReporters,
  silentPassedInCi,
  unitAndScriptProjects,
} from '../vitest.js';

describe('junitReporters', () => {
  it('keeps the default reporter and names the suite after the app', () => {
    expect(junitReporters('api')).toEqual([
      'default',
      ['junit', { outputFile: './test-results/junit.xml', suiteName: 'api' }],
    ]);
  });

  it('gives a variant its own file and suite name', () => {
    expect(junitReporters('connect', 'e2e')).toEqual([
      'default',
      ['junit', { outputFile: './test-results/junit-e2e.xml', suiteName: 'connect-e2e' }],
    ]);
  });
});

describe('silentPassedInCi', () => {
  it('hides the output of passing tests in CI', () => {
    expect(silentPassedInCi({ CI: 'true' })).toBe('passed-only');
  });

  it('shows all output outside CI', () => {
    expect(silentPassedInCi({})).toBe(false);
  });
});

describe('unitAndScriptProjects', () => {
  const SCRIPT_GLOBS = ['src/**/*.script.spec.ts', 'src/**/*.runtime.test.ts'];
  const unit: Parameters<typeof unitAndScriptProjects>[0] = {
    pool: 'threads',
    globalSetup: ['hold.ts'],
    include: ['src/**/*.spec.ts'],
    exclude: ['**/node_modules/**'],
  };

  it('keeps the script specs out of the unit project and gives it the worker cap', () => {
    const [unitProject] = unitAndScriptProjects(unit, { VITEST_MAX_WORKERS: '8' });

    expect(unitProject).toEqual({
      extends: true,
      test: {
        name: 'unit',
        pool: 'threads',
        globalSetup: ['hold.ts'],
        include: ['src/**/*.spec.ts'],
        exclude: ['**/node_modules/**', ...SCRIPT_GLOBS],
        maxWorkers: '8',
      },
    });
  });

  it('runs the script specs after the unit files, in at most two child processes with 60 s limits', () => {
    const [, scripts] = unitAndScriptProjects(unit, { VITEST_MAX_WORKERS: '8' });

    expect(scripts).toEqual({
      extends: true,
      test: {
        name: 'scripts',
        include: SCRIPT_GLOBS,
        exclude: ['**/node_modules/**'],
        pool: 'forks',
        maxWorkers: 2,
        testTimeout: 60_000,
        hookTimeout: 60_000,
        sequence: { groupOrder: 1 },
      },
    });
  });

  it('removes the variable, because vitest would give its value to the scripts project too', () => {
    const env: NodeJS.ProcessEnv = { VITEST_MAX_WORKERS: '8' };

    unitAndScriptProjects(unit, env);

    expect(env).toEqual({});
  });

  it('gives the scripts project a cap of one worker', () => {
    const [unitProject, scripts] = unitAndScriptProjects(unit, { VITEST_MAX_WORKERS: '1' });

    expect(unitProject.test?.maxWorkers).toBe('1');
    expect(scripts.test?.maxWorkers).toBe(1);
  });

  it('passes a percentage to the unit project as vitest would read it', () => {
    const [unitProject, scripts] = unitAndScriptProjects(unit, { VITEST_MAX_WORKERS: '50%' });

    expect(unitProject.test?.maxWorkers).toBe('50%');
    expect(scripts.test?.maxWorkers).toBe(2);
  });

  it.each([{}, { VITEST_MAX_WORKERS: '' }])('leaves the unit project uncapped for the environment %j', (env) => {
    const [unitProject, scripts] = unitAndScriptProjects(unit, env);

    expect(unitProject.test?.maxWorkers).toBeUndefined();
    expect(scripts.test?.maxWorkers).toBe(2);
  });

  it('builds the same projects without a cap when vitest loads the config a second time', () => {
    const env: NodeJS.ProcessEnv = { VITEST_MAX_WORKERS: '8' };
    unitAndScriptProjects(unit, env);

    const [unitProject, scripts] = unitAndScriptProjects(unit, env);

    expect(unitProject.test?.maxWorkers).toBeUndefined();
    expect(scripts.test?.maxWorkers).toBe(2);
  });
});

describe('frontend timeouts', () => {
  const uiFile = (file: string) => readFileSync(path.resolve(import.meta.dirname, '../../../ui', file), 'utf8');
  const numberAfter = (source: string, key: string) =>
    Number(new RegExp(`${key}: ([\\d_]+)`).exec(source)?.[1]?.replaceAll('_', ''));

  it('gives a test more time than its longest async wait', () => {
    expect(FRONTEND_TEST_TIMEOUT_MS).toBe(15_000);
    expect(FRONTEND_ASYNC_UTIL_TIMEOUT_MS).toBe(10_000);
  });

  it('match the literals of packages/ui', () => {
    expect(numberAfter(uiFile('vitest.config.ts'), 'testTimeout')).toBe(FRONTEND_TEST_TIMEOUT_MS);
    expect(numberAfter(uiFile('src/test/setup.ts'), 'asyncUtilTimeout')).toBe(FRONTEND_ASYNC_UTIL_TIMEOUT_MS);
  });
});

describe('collectRetried', () => {
  const test = (fullName: string, retryCount: number | undefined, state: string) => ({
    fullName,
    diagnostic: () => (retryCount === undefined ? undefined : { retryCount }),
    result: () => ({ state }),
  });

  it('lists only the tests that ran more than one time', () => {
    const modules = [
      {
        relativeModuleId: 'src/a.int.spec.ts',
        children: {
          allTests: () => [test('a > first try', 0, 'passed'), test('a > third try', 2, 'passed')],
        },
      },
      {
        relativeModuleId: 'src/b.int.spec.ts',
        children: { allTests: () => [test('b > never passes', 2, 'failed'), test('b > skipped', undefined, 'skipped')] },
      },
    ];

    expect(collectRetried(modules)).toEqual([
      { file: 'src/a.int.spec.ts', name: 'a > third try', retries: 2, state: 'passed' },
      { file: 'src/b.int.spec.ts', name: 'b > never passes', retries: 2, state: 'failed' },
    ]);
  });
});
