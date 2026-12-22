import { collectPluginRoleGrants } from '@hydrahost/plugin-sdk';
import pluginsConfig from '@hydrahost/plugins-config';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { isPublicMirror, parseNegations, parsePathsManifest, published } from '../../../scripts/lib/public-paths.mjs';

// The RBAC page's core and plugin permission tables and the core counts must match the code.
const docs = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(docs, '../..');
const PAGE = readFileSync(join(docs, 'content/organizations/rbac.mdx'), 'utf8');
const CATALOG = readFileSync(join(docs, '../../packages/auth/src/rbac/main-app-permissions.ts'), 'utf8');

const onPublicMirror = isPublicMirror(repoRoot);
const isPublishedPath = (() => {
  if (onPublicMirror) return () => true;
  const raw = readFileSync(join(repoRoot, '.public-paths'), 'utf8');
  const allow = parsePathsManifest(raw);
  const deny = parseNegations(raw);
  return (path) => published(path, allow, deny);
})();

const isDocumentedPlugin = (entry) => {
  const pkgPath = `packages/plugins/${entry.plugin.id}/package.json`;
  if (existsSync(join(repoRoot, pkgPath)) && isPublishedPath(pkgPath)) return true;
  return Object.keys(entry.plugin.roleGrants ?? {}).length > 0;
};

const group = (pairs) => {
  const byResource = new Map();
  for (const [resource, action] of pairs) byResource.set(resource, [...(byResource.get(resource) ?? []), action]);
  return byResource;
};
const sorted = (byResource) =>
  Object.fromEntries([...byResource].map(([r, a]) => [r, [...a].sort()]).sort(([a], [b]) => a.localeCompare(b)));
const parseTable = (table) =>
  group(
    [...table.matchAll(/^\| `([a-z.-]+)`\s*\| ([^|]+?)\s*\|/gm)].flatMap(([, resource, actions]) =>
      actions.split(',').map((a) => [resource, a.trim()]),
    ),
  );

const core = group(
  [...CATALOG.matchAll(/resource:\s*'([^']+)',\s*action:\s*'([^']+)'/g)].map(([, resource, action]) => [
    resource,
    action,
  ]),
);
const operatorScope = [...CATALOG.matchAll(/\{[^{}]*\}/g)]
  .map(([entry]) => entry)
  .filter((entry) => /scope:\s*'operator'/.test(entry))
  .map((entry) => entry.match(/resource:\s*'([^']+)',\s*action:\s*'([^']+)'/))
  .map(([, resource, action]) => `${resource}:${action}`);
const declaredBy = (entries) =>
  group(
    entries.flatMap((entry) =>
      (entry.plugin.permissions ?? []).map((permission) => [permission.resource, permission.action]),
    ),
  );
const plugins = declaredBy(pluginsConfig.filter(isDocumentedPlugin));
const registered = declaredBy(pluginsConfig);

const pluginStart = PAGE.indexOf('Plugins add permissions');
const coreTable = PAGE.slice(PAGE.indexOf('| Resource '), pluginStart);
const pluginTable = PAGE.slice(pluginStart, PAGE.indexOf('\n\n', PAGE.indexOf('| Resource ', pluginStart)));

test('the core catalog table lists every resource and action in the code', () => {
  assert.deepEqual(sorted(parseTable(coreTable)), sorted(core));
});

test('the catalog counts match the code', () => {
  const total = [...core.values()].reduce((n, actions) => n + actions.length, 0);
  assert.ok(PAGE.includes(`The core catalog defines ${total} permissions across ${core.size} resources:`));
});

test('the operator-scope sentence names exactly the operator-scope keys of the core catalog', () => {
  const marker = ' are the operator-scope permissions of the core catalog';
  const sentence = PAGE.split('\n').find((line) => line.includes(marker));
  assert.ok(sentence, 'the operator-scope sentence is missing from the page');
  const named = [...sentence.slice(0, sentence.indexOf(marker)).matchAll(/`([^`]+)`/g)].map(([, key]) => key);
  assert.ok(operatorScope.length > 0);
  assert.deepEqual([...named].sort(), [...operatorScope].sort());
});

test('the plugin permissions table lists every permission the documented plugins declare', () => {
  assert.ok(plugins.size > 0);
  const listed = sorted(parseTable(pluginTable));
  const declared = sorted(plugins);
  for (const [resource, actions] of Object.entries(declared)) {
    const drift = `${resource}: table=${JSON.stringify(listed[resource])} registry=${JSON.stringify(actions)}`;
    assert.deepEqual(listed[resource], actions, drift);
  }
  if (onPublicMirror) return;
  const known = sorted(registered);
  for (const [resource, actions] of Object.entries(listed)) {
    const drift = `${resource}: table=${JSON.stringify(actions)} registry=${JSON.stringify(known[resource])}`;
    assert.deepEqual(actions, known[resource], drift);
  }
});

const ROLES = readFileSync(join(docs, '../api/src/permissions/permissions.constants.ts'), 'utf8')
  .split('\n')
  .filter((line) => !line.trim().startsWith('//'))
  .join('\n');
const roleKeys = (name) => {
  const block = ROLES.match(new RegExp(`const ${name} = (?:new Set\\()?known\\(([^)]*)\\)`))?.[1] ?? '';
  return [...block.matchAll(/'([^']+)'/g)].map(([, key]) => key);
};
const roleRow = (role) => PAGE.match(new RegExp(`^\\| \\*\\*${role}\\*\\*\\s*\\|([^\\n]+)$`, 'm'))?.[1] ?? '';
const pluginNames = new Map(
  [...pluginTable.matchAll(/^\| `([a-z-]+)`\s*\|[^|]+\|\s*([^|]+?)\s*\|$/gm)].map(([, resource, name]) => [
    resource,
    name,
  ]),
);

const ROLE_ROWS = {
  Member: {
    keys: 'memberKeys',
    slug: 'member',
    phrases: {
      'api-key:create': 'API key creation',
      'deployment:create': 'deployment and deployment-project lifecycle',
      'deployment:update': 'deployment and deployment-project lifecycle',
      'deployment:delete': 'deployment and deployment-project lifecycle',
      'deployment-project:create': 'deployment and deployment-project lifecycle',
      'deployment-project:update': 'deployment and deployment-project lifecycle',
      'deployment-project:delete': 'deployment and deployment-project lifecycle',
      'lifecycle-request:create': 'lifecycle requests',
      'ssh-key:create': 'SSH keys',
      'ssh-key:delete': 'SSH keys',
      'inventory:create': 'provisioning from inventory',
      'device:power-control': 'power control',
      'ipam:create': 'create rights on IPAM, DCIM, network, tag, and zone records',
      'dcim:create': 'create rights on IPAM, DCIM, network, tag, and zone records',
      'network:create': 'create rights on IPAM, DCIM, network, tag, and zone records',
      'tag:create': 'create rights on IPAM, DCIM, network, tag, and zone records',
      'zone:create': 'create rights on IPAM, DCIM, network, tag, and zone records',
      'reservation-invite:create': 'full write control (create, update, delete) of reservation invites',
      'reservation-invite:update': 'full write control (create, update, delete) of reservation invites',
      'reservation-invite:delete': 'full write control (create, update, delete) of reservation invites',
    },
  },
  Operator: {
    keys: 'operatorKeys',
    slug: 'operator',
    phrases: {
      'device:update': 'update devices',
      'device:health-check': 'request health checks',
      'device-agent:revoke': '`device-agent:revoke`',
      'device-secret:access': '`device-secret:access`',
      'device-token:access': 'device tokens',
      'job-log:access': 'read job logs',
      'event-log:access': 'the event log',
      'zone:register': 'mint zone registration tokens',
      'zone:update': 'create and update DCIM, IPAM, network, tag, and zone records',
      'dcim:update': 'create and update DCIM, IPAM, network, tag, and zone records',
      'ipam:update': 'create and update DCIM, IPAM, network, tag, and zone records',
      'network:update': 'create and update DCIM, IPAM, network, tag, and zone records',
      'tag:update': 'create and update DCIM, IPAM, network, tag, and zone records',
    },
  },
  Reader: {
    keys: 'readerKeys',
    slug: 'reader',
    phrases: {
      'organization:read': 'the organization',
      'member:read': 'its members',
      'device:read': 'devices',
      'deployment:read': 'deployments',
      'deployment-project:read': 'deployment projects',
      'lifecycle-request:read': 'lifecycle requests',
      'zone:read': 'zones',
      'inventory:read': 'inventory',
      'ssh-key:read': 'SSH keys',
      'dcim:read': 'DCIM',
      'ipam:read': 'IPAM',
      'network:read': 'network',
      'cloud-init-template:read': 'cloud-init templates',
      'device-model:read': 'device models',
      'manufacturer:read': 'manufacturers',
      'tag:read': 'tags',
      'reservation-invite:read': 'reservation invites',
      'job:read': 'jobs',
    },
  },
  Billing: {
    keys: 'billingKeys',
    slug: 'billing',
    phrases: {
      'organization:read': 'the organization',
      'member:read': 'its members',
      'deployment:read': 'deployments',
      'deployment-project:read': 'deployment projects',
    },
  },
};

for (const [role, { keys, slug, phrases }] of Object.entries(ROLE_ROWS)) {
  test(`the ${role} row describes every key the ${role} role is seeded with`, () => {
    const row = roleRow(role);
    assert.ok(row, `no ${role} row`);
    assert.deepEqual(Object.keys(phrases).sort(), roleKeys(keys).sort());
    for (const [key, phrase] of Object.entries(phrases)) assert.ok(row.includes(phrase), `${key}: "${phrase}"`);
  });

  test(`the ${role} row names every plugin permission granted to the ${role} role`, () => {
    const row = roleRow(role);
    const granted = collectPluginRoleGrants(pluginsConfig).get(slug) ?? [];
    for (const key of granted) {
      const name = pluginNames.get(key.split(':')[0]);
      assert.ok(row.includes(`\`${key}\``) || (name && row.includes(name)), key);
    }
  });
}

test('the Admin row names every owner-only key the Admin role is seeded without', () => {
  const ownerOnly = roleKeys('ownerOnly');
  assert.ok(ownerOnly.length > 0);
  const row = roleRow('Admin');
  assert.deepEqual([...row.matchAll(/`([a-z-]+:[a-z-]+)`/g)].map(([, key]) => key).sort(), [...ownerOnly].sort());
});
