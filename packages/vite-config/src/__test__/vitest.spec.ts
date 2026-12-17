// proves the report path and suite name of each test variant, and that passing tests are silent only in CI.
import { describe, expect, it } from 'vitest';

import { junitReporters, silentPassedInCi } from '../vitest.js';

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
