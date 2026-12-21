import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import type { TestProjectInlineConfiguration } from 'vitest/config';
import type { Reporter } from 'vitest/node';

type TestVariant = 'int' | 'e2e';
type JUnitReporter = ['junit', { outputFile: string; suiteName: string }];

// the CI test jobs collect test-results/junit*.xml of each app; the suite name tells the apps apart in the report
export function junitReporters(app: string, variant?: TestVariant): ['default', JUnitReporter] {
  const suffix = variant ? `-${variant}` : '';
  return ['default', ['junit', { outputFile: `./test-results/junit${suffix}.xml`, suiteName: `${app}${suffix}` }]];
}

// hides console output only: a logger that writes to process.stdout still prints
export function silentPassedInCi(env: NodeJS.ProcessEnv = process.env): 'passed-only' | false {
  return env.CI ? 'passed-only' : false;
}

export const SCRIPT_SPEC_GLOBS = ['src/**/*.script.spec.ts', 'src/**/*.runtime.test.ts'];
const SCRIPT_MAX_WORKERS = 2;
const SCRIPT_TIMEOUT_MS = 60_000;

type ProjectTestConfig = NonNullable<TestProjectInlineConfiguration['test']>;
export interface UnitProjectFiles {
  include: string[];
  exclude: string[];
}
type UnitProject = Pick<ProjectTestConfig, 'pool' | 'globalSetup'> & UnitProjectFiles;

// the files of the worker-thread project: what the app names, less the files of the scripts project
export function unitProjectFiles({ include, exclude }: UnitProjectFiles): UnitProjectFiles {
  return { include, exclude: [...exclude, ...SCRIPT_SPEC_GLOBS] };
}

// vitest gives VITEST_MAX_WORKERS to every project, so a project keeps its own cap only when the variable is gone
function takeWorkerCap(env: NodeJS.ProcessEnv): string | undefined {
  const cap = env.VITEST_MAX_WORKERS || undefined;
  delete env.VITEST_MAX_WORKERS;
  return cap;
}

// a spawn from the large worker-thread process is slow, so the specs that start real processes run after the unit
// files, in a few small child processes
export function unitAndScriptProjects(
  unit: UnitProject,
  env: NodeJS.ProcessEnv = process.env,
): [unit: TestProjectInlineConfiguration, scripts: TestProjectInlineConfiguration] {
  const cap = takeWorkerCap(env);
  return [
    {
      extends: true,
      test: {
        name: 'unit',
        ...unit,
        ...unitProjectFiles(unit),
        ...(cap ? { maxWorkers: cap } : {}),
      },
    },
    {
      extends: true,
      test: {
        name: 'scripts',
        include: SCRIPT_SPEC_GLOBS,
        exclude: unit.exclude,
        pool: 'forks',
        maxWorkers: Math.min(Number.parseInt(cap ?? '', 10) || SCRIPT_MAX_WORKERS, SCRIPT_MAX_WORKERS),
        testTimeout: SCRIPT_TIMEOUT_MS,
        hookTimeout: SCRIPT_TIMEOUT_MS,
        sequence: { groupOrder: 1 },
      },
    },
  ];
}

// a jsdom spec that takes 120 ms locally passes five seconds on a busy ci runner
export const FRONTEND_TEST_TIMEOUT_MS = 15_000;

// waitFor and findBy default to 1000 ms, which a lazy chunk or a routed page misses on a busy ci runner
export const FRONTEND_ASYNC_UTIL_TIMEOUT_MS = 10_000;

export interface RetriedTest {
  file: string;
  name: string;
  retries: number;
  state: string;
}

interface ReportedTest {
  fullName: string;
  diagnostic(): { retryCount: number } | undefined;
  result(): { state: string };
}

interface ReportedModule {
  relativeModuleId: string;
  children: { allTests(): Iterable<ReportedTest> };
}

export function collectRetried(testModules: Iterable<ReportedModule>): RetriedTest[] {
  const retried: RetriedTest[] = [];
  for (const testModule of testModules) {
    for (const test of testModule.children.allTests()) {
      const retries = test.diagnostic()?.retryCount ?? 0;
      if (retries > 0) {
        retried.push({ file: testModule.relativeModuleId, name: test.fullName, retries, state: test.result().state });
      }
    }
  }
  return retried;
}

// vitest's junit report has no retry count, so a test that passes on a retry looks like a clean pass there
export function retriedTestsReporter(variant: TestVariant): Reporter {
  let root = process.cwd();
  return {
    onInit(vitest) {
      root = vitest.config.root;
    },
    onTestRunEnd(testModules) {
      const outputFile = path.resolve(root, `test-results/retried-${variant}.json`);
      mkdirSync(path.dirname(outputFile), { recursive: true });
      writeFileSync(outputFile, `${JSON.stringify(collectRetried(testModules), null, 2)}\n`);
    },
  };
}
