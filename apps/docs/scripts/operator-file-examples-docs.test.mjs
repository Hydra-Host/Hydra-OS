// proves the first TypeScript and JSON blocks under "The operator file" are the example files at the repo root
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const read = (path) => readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8');
const page = read('apps/docs/content/extend/installing-plugins.mdx');

function firstBlock(lang) {
  const start = page.indexOf('\n## The operator file\n');
  assert.notEqual(start, -1, 'the page has no "The operator file" section');
  const match = new RegExp('```' + lang + '\\n([\\s\\S]*?)\\n```').exec(page.slice(start));
  assert.ok(match, `the section has no ${lang} block`);
  return match[1];
}

test('the TypeScript block is hydraos.config.example.ts', () => {
  assert.equal(firstBlock('ts'), read('hydraos.config.example.ts').trimEnd());
});

test('the JSON block is hydraos.config.example.json', () => {
  assert.equal(firstBlock('json'), read('hydraos.config.example.json').trimEnd());
});
