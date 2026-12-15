// Proves the vitest config of this package keeps one worker when the environment asks for more.
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveConfig } from 'vitest/node';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));

describe('vitest config of the database package', () => {
  afterEach(() => {
    delete process.env.VITEST_MAX_WORKERS;
  });

  it('runs the test files on one worker under a VITEST_MAX_WORKERS cap', async () => {
    process.env.VITEST_MAX_WORKERS = '16';

    const { vitestConfig, viteConfig } = await resolveConfig({ root: packageRoot, watch: false });

    expect(viteConfig.test?.fileParallelism).toBe(false);
    expect(vitestConfig.maxWorkers).toBe(1);
  });
});
