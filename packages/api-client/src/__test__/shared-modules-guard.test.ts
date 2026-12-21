// Proves that no spec file of this package mocks a module: vitest.config.ts sets isolate: false, so a mock
// would stay in the modules of the next file. Each client package holds a copy: they share no test helper.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..');
const MODULE_MOCK = /\bvi\.(mock|doMock)\(/;

function specFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return specFiles(path);
    return /\.(test|spec)\.ts$/.test(entry.name) ? [path] : [];
  });
}

describe('spec files that share modules', () => {
  it('call neither vi.mock nor vi.doMock', () => {
    const files = specFiles(SRC);

    const mocking = files.filter((file) => MODULE_MOCK.test(readFileSync(file, 'utf8')));

    expect(files.length).toBeGreaterThan(1);
    expect(mocking.map((file) => relative(SRC, file))).toEqual([]);
  });
});
