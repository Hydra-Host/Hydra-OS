import { describe, expect, it } from 'vitest';
import { hasTemplate, readTemplate } from './env-template-test-helpers';

// Without this line the hub falls back to a placeholder prefix that does not resolve, and every gpuval pull fails.
describe.skipIf(!hasTemplate('brokkr.env.tpl'))('brokkr.env.tpl gpuval image prefix', () => {
  it('renders the Vault key when it is set, and the registry cache path of the gpuval images when it is not', () => {
    expect(readTemplate('brokkr.env.tpl')).toMatch(
      /\{\{- with index \.Data\.data "inference-benchmarks-image-prefix" \}\}\nINFERENCE_BENCHMARKS_IMAGE_PREFIX=\{\{ \. \}\}\n\{\{- else \}\}\nINFERENCE_BENCHMARKS_IMAGE_PREFIX=brokkr\.lan:5000\/\S+\/inference-benchmarks\/\n\{\{- end \}\}/,
    );
  });
});
