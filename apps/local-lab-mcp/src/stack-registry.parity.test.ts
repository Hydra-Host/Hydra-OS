import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ENTRY_FILENAME_PATTERN, readStackRegistry } from './stack-registry.js';

const LAB_READER = fileURLToPath(new URL('../../local-lab/src/services/stack-registry-client.ts', import.meta.url));

function labSource(): string {
  return readFileSync(LAB_READER, 'utf8');
}

function labEntryPattern(): RegExp {
  const match = labSource().match(/readdirSync\(this\.dir\)\.filter\(\(\w+\) => \/(.+?)\/\.test\(\w+\)\)/);
  if (!match) throw new Error(`entry filename filter not found in ${LAB_READER}`);
  return new RegExp(match[1] ?? '');
}

describe('stack registry parity with the lab-side reader', () => {
  it('accepts the same entry filenames', () => {
    expect(ENTRY_FILENAME_PATTERN.source).toBe(labEntryPattern().source);
  });

  it('reads exactly the files the lab-side filter accepts', () => {
    const names = ['stack-0.json', 'stack-12.json', 'stack-x.json', 'stack-1.json.bak', 'stack.json', 'notes.txt'];
    const dir = mkdtempSync(join(tmpdir(), 'lab-mcp-parity-'));
    names.forEach((name, index) =>
      writeFileSync(join(dir, name), JSON.stringify({ slot: index, checkout: `/checkouts/${index}` })),
    );
    const accepted = names.filter((name) => labEntryPattern().test(name));
    expect(accepted).toEqual(['stack-0.json', 'stack-12.json']);
    expect(readStackRegistry(dir).map((entry) => entry.slot)).toEqual(
      accepted.map((name) => names.indexOf(name)).sort((a, b) => a - b),
    );
  });
});
