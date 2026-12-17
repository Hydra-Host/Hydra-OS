import process from 'node:process';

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
