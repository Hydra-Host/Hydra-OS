// Proves the hub's env file loader keeps a variable that is already set and skips a file it cannot read.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadEnvFileIfReadable } from '../load-env';

const KEYS = ['HUB_LOAD_ENV_PLAIN', 'HUB_LOAD_ENV_QUOTED', 'HUB_LOAD_ENV_PRESET', 'HUB_LOAD_ENV_MULTILINE'];
const env = process.env;

describe('loadEnvFileIfReadable', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hub-load-env-'));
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
        'HUB_LOAD_ENV_PLAIN=plain value # trailing comment',
        'export HUB_LOAD_ENV_QUOTED="quoted # kept"',
        'HUB_LOAD_ENV_MULTILINE="first',
        'second"',
        '',
      ].join('\n'),
    );

    loadEnvFileIfReadable(file);

    expect(env.HUB_LOAD_ENV_PLAIN).toBe('plain value');
    expect(env.HUB_LOAD_ENV_QUOTED).toBe('quoted # kept');
    expect(env.HUB_LOAD_ENV_MULTILINE).toBe('first\nsecond');
  });

  it('keeps a variable that the environment already sets', () => {
    const file = join(dir, '.env');
    writeFileSync(file, 'HUB_LOAD_ENV_PRESET=from-file\nHUB_LOAD_ENV_PLAIN=from-file\n');
    env.HUB_LOAD_ENV_PRESET = 'from-environment';

    loadEnvFileIfReadable(file);

    expect(env.HUB_LOAD_ENV_PRESET).toBe('from-environment');
    expect(env.HUB_LOAD_ENV_PLAIN).toBe('from-file');
  });

  it('skips a file that does not exist', () => {
    expect(() => loadEnvFileIfReadable(join(dir, 'absent.env'))).not.toThrow();
    expect(env.HUB_LOAD_ENV_PLAIN).toBeUndefined();
  });

  it('skips a path that is a directory', () => {
    const directory = join(dir, '.env');
    mkdirSync(directory);

    expect(() => loadEnvFileIfReadable(directory)).not.toThrow();
  });
});
