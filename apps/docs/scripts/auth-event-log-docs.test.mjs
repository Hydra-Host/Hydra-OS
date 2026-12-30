import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The authentication events table must list exactly the action keys that the hub writes in auth-client.module.ts.
const docs = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(docs, path), 'utf8');

const PAGE = 'content/security/audit-and-event-log.mdx';
const MODULE = '../api/src/auth/auth-client.module.ts';

const sorted = (keys) => [...new Set(keys)].sort();

const recordedKeys = (source) =>
  sorted([
    ...[...source.matchAll(/actionKey: '([a-z-]+\.[a-z-]+)'/g)].map(([, key]) => key),
    ...[...source.matchAll(/'password-reset-(requested|completed)'/g)].map(
      ([, action]) => `user.password-reset-${action}`,
    ),
  ]);

const documentedKeys = (page) => {
  const section = page.split('## Authentication events')[1].split('\n## ')[0];
  return sorted([...section.matchAll(/^\| `([a-z-]+\.[a-z-]+)`/gm)].map(([, key]) => key));
};

test('the authentication events table lists exactly the action keys the hub writes', () => {
  const recorded = recordedKeys(read(MODULE));
  assert.ok(recorded.length >= 4);
  assert.deepEqual(documentedKeys(read(PAGE)), recorded);
});

test('the hub builds the password reset key from the action it records', () => {
  assert.match(read(MODULE), /actionKey: `user\.\$\{action\}`/);
});
