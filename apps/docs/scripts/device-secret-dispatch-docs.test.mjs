import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The docs must match DeviceSecretService, which audits a system-actor dispatch on the fail-soft path.
const docs = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(docs, path), 'utf8');

const PAGE = 'content/security/secrets-and-device-tokens.mdx';
const SERVICE = '../api/src/device-secret/device-secret.service.ts';

test('the device-secret service audits a dispatch of every actor outside a transaction', () => {
  const dispatch = read(SERVICE).split('async getCurrentSealedByKind(')[1].split('async getRevealableVersion(')[0];
  assert.match(dispatch, /await this\.audit\.record\(\{\s*deviceId,\s*event: DeviceSecretAuditEventType\.DISPATCH,/);
});

test('no docs page promises a DISPATCH row for every dispatch', () => {
  assert.doesNotMatch(read(PAGE), /audit event for (each|every) dispatch/i);
});

test('the reveal-flow page says system dispatches are audited best-effort', () => {
  const section = read(PAGE).split('## The audited reveal flow')[1].split('\n## ')[0];
  assert.match(section, /runs as the system actor/);
  assert.match(section, /system dispatch row is best-effort/);
  assert.match(section, /health-check sweep/);
});
