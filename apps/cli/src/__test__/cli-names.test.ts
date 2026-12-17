// Proves the package.json bin map installs exactly the command names cli-core's CLI_NAMES recognizes.
import { CLI_NAMES } from '@repo/cli-core/cli-name';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

const BinManifestSchema = z.object({ bin: z.record(z.string()) });

describe('cli bin names', () => {
  it('match CLI_NAMES', () => {
    const { bin } = BinManifestSchema.parse(
      JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')),
    );
    expect(Object.keys(bin).filter((name) => !name.endsWith('-mcp'))).toEqual([...CLI_NAMES]);
  });
});
