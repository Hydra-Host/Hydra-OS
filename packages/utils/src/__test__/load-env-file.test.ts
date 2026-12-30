import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadEnvFileIfReadable } from '../load-env-file';

const KEYS = ['UTILS_LOAD_ENV_PLAIN', 'UTILS_LOAD_ENV_QUOTED', 'UTILS_LOAD_ENV_PRESET', 'UTILS_LOAD_ENV_MULTILINE'];
const env = process.env;

describe('loadEnvFileIfReadable', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'load-env-file-'));
    KEYS.forEach((key) => delete env[key]);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    KEYS.forEach((key) => delete env[key]);
  });

  it('loads the variables of the file', () => {
    const file = join(dir, '.env');
    writeFileSync(
      file,
      [
        '# a comment',
        'UTILS_LOAD_ENV_PLAIN=plain value # trailing comment',
        'export UTILS_LOAD_ENV_QUOTED="quoted # kept"',
        'UTILS_LOAD_ENV_MULTILINE="first',
        'second"',
        '',
      ].join('\n'),
    );

    expect(loadEnvFileIfReadable(process, file)).toBe(true);

    expect(env.UTILS_LOAD_ENV_PLAIN).toBe('plain value');
    expect(env.UTILS_LOAD_ENV_QUOTED).toBe('quoted # kept');
    expect(env.UTILS_LOAD_ENV_MULTILINE).toBe('first\nsecond');
  });

  it('keeps a variable that the environment already sets', () => {
    const file = join(dir, '.env');
    writeFileSync(file, 'UTILS_LOAD_ENV_PRESET=from-file\nUTILS_LOAD_ENV_PLAIN=from-file\n');
    env.UTILS_LOAD_ENV_PRESET = 'from-environment';

    expect(loadEnvFileIfReadable(process, file)).toBe(true);

    expect(env.UTILS_LOAD_ENV_PRESET).toBe('from-environment');
    expect(env.UTILS_LOAD_ENV_PLAIN).toBe('from-file');
  });

  it('skips a file that does not exist', () => {
    expect(loadEnvFileIfReadable(process, join(dir, 'absent.env'))).toBe(false);
    expect(env.UTILS_LOAD_ENV_PLAIN).toBeUndefined();
  });

  it('skips a path that is a directory', () => {
    const directory = join(dir, '.env');
    mkdirSync(directory);

    expect(loadEnvFileIfReadable(process, directory)).toBe(false);
  });
});
