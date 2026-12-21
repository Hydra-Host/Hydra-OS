// proves the plugin guide lists every core slot with its kind and replace flag, and that its Code lines name real files.
import { CORE_SLOT_REPLACEABLE, CORE_SLOTS } from '@hydrahost/plugin-sdk';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const GUIDE = readFileSync(join(ROOT, 'CONTRIBUTING-PLUGINS.md'), 'utf8').split('\n');
const SLOT_ROW = /^\| `([a-z-]+)` +\| `([a-z.]+)` +\| (yes|no) +\|/;

test('the slot table lists each core slot with its kind and replace flag', () => {
  const rows = GUIDE.flatMap((line) => {
    const match = SLOT_ROW.exec(line);
    return match === null ? [] : [`${match[1]} ${match[2]} ${match[3]}`];
  });
  const expected = CORE_SLOTS.map((slot) => `${slot.id} ${slot.kind} ${CORE_SLOT_REPLACEABLE[slot.id] ? 'yes' : 'no'}`);

  assert.deepEqual(rows.sort(), expected.sort());
});

test('each diagram Code line names files that exist', () => {
  const paths = GUIDE.filter((line) => line.startsWith('Code: ')).flatMap((line) =>
    [...line.matchAll(/`([^`]+\/[^`]+)`/g)].map((match) => match[1]),
  );

  assert.ok(paths.length >= 2, 'the guide has no Code lines');
  assert.deepEqual(
    paths.filter((path) => !existsSync(join(ROOT, path))),
    [],
  );
});

test('the sidebar-nav shape names each member of SidebarNavContribution', () => {
  const slots = readFileSync(join(ROOT, 'packages', 'plugin-sdk', 'src', 'slots.ts'), 'utf8');
  const body = /^export interface SidebarNavContribution \{\n([\s\S]*?)\n\}$/m.exec(slots)?.[1] ?? '';
  const members = [...body.matchAll(/^ {2}(\w+)\??:/gm)].map((match) => match[1]);
  const shape = GUIDE.find((line) => line.startsWith('| `sidebar-nav`')) ?? '';

  assert.ok(members.length > 0, 'SidebarNavContribution has no members');
  assert.deepEqual(
    members.filter((member) => !new RegExp(`[{,] ${member}\\??[,} ]`).test(shape)),
    [],
  );
});
