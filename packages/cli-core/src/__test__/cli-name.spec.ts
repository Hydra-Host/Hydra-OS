import { afterEach, describe, expect, it } from 'vitest';

import { cliName, setCliName } from '../cli-name.js';

describe('cliName', () => {
  afterEach(() => setCliName(undefined));

  it.each([
    ['/usr/local/bin/hydraos', 'hydraos'],
    ['/usr/local/bin/brokkr', 'brokkr'],
    ['brokkr', 'brokkr'],
    ['/repo/apps/cli/dist/index.js', 'hydraos'],
    ['/repo/apps/cli/src/index.ts', 'hydraos'],
    [undefined, 'hydraos'],
  ])('reads %s as %s', (invokedAs, expected) => {
    setCliName(invokedAs);
    expect(cliName()).toBe(expected);
  });
});
