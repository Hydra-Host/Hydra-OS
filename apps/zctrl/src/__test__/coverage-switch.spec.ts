// proves that the coverage floor of the test task is switched by ZCTRL_COVERAGE alone and that turbo hashes the
// variable, its own config and the telegraf-manager Dockerfile, by reading the test script, the Vitest config and
// the root turbo.json.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

const appDir = path.resolve(__dirname, '../..');

const TaskSchema = z
  .object({
    dependsOn: z.array(z.string()),
    env: z.array(z.string()),
    passThroughEnv: z.array(z.string()),
    inputs: z.array(z.string()).optional(),
  })
  .strict();
const TurboSchema = z.object({ tasks: z.object({ test: TaskSchema, 'zctrl#test': TaskSchema }) });
const ManifestSchema = z.object({ scripts: z.object({ test: z.string(), 'test:cov': z.string() }) });

function readTurbo() {
  const text = readFileSync(path.join(appDir, '../../turbo.json'), 'utf8');
  const withoutComments = text
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  return TurboSchema.parse(JSON.parse(withoutComments)).tasks;
}

describe('zctrl coverage switch', () => {
  it('keeps the coverage flag out of the test script and in test:cov', () => {
    const { scripts } = ManifestSchema.parse(JSON.parse(readFileSync(path.join(appDir, 'package.json'), 'utf8')));
    expect(scripts.test).not.toContain('--coverage');
    expect(scripts['test:cov']).toContain('--coverage');
  });

  it('hashes ZCTRL_COVERAGE, turbo.json and the telegraf-manager Dockerfile into zctrl#test and nothing else', () => {
    const { test, 'zctrl#test': zctrlTest } = readTurbo();
    expect(zctrlTest).toEqual({
      ...test,
      env: [...test.env, 'ZCTRL_COVERAGE'],
      inputs: ['$TURBO_DEFAULT$', '$TURBO_ROOT$/turbo.json', '$TURBO_ROOT$/apps/telegraf-manager/Dockerfile'],
    });
  });

  it('turns coverage on for the values true and 1 of the variable, and for no other', () => {
    expect(readFileSync(path.join(appDir, 'vitest.config.ts'), 'utf8')).toContain(
      "enabled: ['true', '1'].includes(process.env.ZCTRL_COVERAGE ?? ''),",
    );
  });
});
