// Proves the plugin management schemas accept the documented bodies, and that each route states its request and its errors.
import { describe, expect, it } from 'vitest';
import { contract } from '../../contract/index';
import { pluginManagementRoutes } from '../../contract/plugin-management';
import * as root from '../../index';
import * as schemas from '../index';
import {
  PluginCheckResultSchema,
  PluginLayerEditBatchRequestSchema,
  PluginLayerEditRequestSchema,
  PluginLayerEditSchema,
  PluginLayerVersionRequestSchema,
  PluginManagementStateSchema,
  PluginRevisionListSchema,
  PluginRevisionNumberParamsSchema,
} from '../plugin-management';

const FOO = '@example/plugin-foo';
const LAYER = {
  plugins: [{ package: FOO, enabled: true, settings: { level: 3 } }],
  bind: { 'hydraos/geocoder/v1': 'foo', 'hydraos/sdn-provider/v1': { INFINIBAND: 'foo' } },
  prefer: { 'hydraos/billing/v1': ['foo', 'bar'] },
  grants: { foo: ['gate:test.gate'] },
};
const CHANGE = { area: 'setting', subject: FOO, key: 'level', before: 2, after: 3 };

const STATE = {
  management: 'config',
  appliedRevision: 4,
  bootedRevision: 3,
  recovery: null,
  snapshotStepSeen: true,
  restartRequired: true,
  pendingVersion: 2,
  pending: {
    version: 2,
    baseRevision: 4,
    edits: [{ kind: 'setting', package: FOO, key: 'level', value: 3 }],
    changes: [CHANGE],
    authors: ['operator@example.com'],
  },
  layer: LAYER,
  locks: [{ area: 'enabled', subject: FOO, source: 'HYDRAOS_PLUGIN_FOO_ENABLED' }],
  processes: [{ hostname: 'hub-0', revision: 3, lastSeenAt: '2026-01-01T00:00:00.000Z' }],
  canWriteConfig: true,
  canWriteGrants: false,
};

const EDITS = [
  { kind: 'enabled', package: FOO, value: null },
  { kind: 'setting', package: FOO, key: 'level', value: { nested: [1, 2] } },
  { kind: 'setting', package: FOO, key: 'level', remove: true },
  { kind: 'bind', contract: 'hydraos/geocoder/v1', plugin: 'foo' },
  { kind: 'bind', contract: 'hydraos/sdn-provider/v1', key: 'INFINIBAND', plugin: null },
  { kind: 'prefer', contract: 'hydraos/billing/v1', plugins: ['foo', 'bar'] },
  { kind: 'prefer', contract: 'hydraos/billing/v1', plugins: null },
  { kind: 'grant', pluginId: 'foo', item: 'gate:test.gate', granted: true },
  { kind: 'replace', document: LAYER },
];

const STATE_ROUTES = [
  'getPluginManagement',
  'addPluginLayerEdit',
  'addPluginLayerEdits',
  'discardPluginLayerPending',
  'applyPluginLayerPending',
  'rollbackPluginRevision',
] as const;
const WRITE_ROUTES = [
  'addPluginLayerEdit',
  'addPluginLayerEdits',
  'discardPluginLayerPending',
  'checkPluginLayerPending',
  'applyPluginLayerPending',
  'rollbackPluginRevision',
] as const;
const VERSION_ROUTES = ['discardPluginLayerPending', 'applyPluginLayerPending', 'rollbackPluginRevision'] as const;

describe('PluginLayerEditSchema', () => {
  it.each(EDITS)('accepts the $kind edit', (edit) => {
    expect(PluginLayerEditSchema.parse(edit)).toEqual(edit);
  });

  it('has six kinds', () => {
    expect([...PluginLayerEditSchema.optionsMap.keys()]).toEqual([
      'enabled',
      'setting',
      'bind',
      'prefer',
      'grant',
      'replace',
    ]);
  });

  it('rejects an unknown kind', () => {
    expect(PluginLayerEditSchema.safeParse({ kind: 'install', package: FOO }).success).toBe(false);
  });

  it('rejects a replace edit whose document has a key outside the layer', () => {
    const document = { ...LAYER, extends: ['@hydrahost/preset-recommended'] };
    expect(PluginLayerEditSchema.safeParse({ kind: 'replace', document }).success).toBe(false);
    expect(PluginLayerEditSchema.safeParse({ kind: 'replace', document: { ...LAYER, management: 'full' } }).success).toBe(
      false,
    );
  });

  it('rejects an enabled edit with no value', () => {
    expect(PluginLayerEditSchema.safeParse({ kind: 'enabled', package: FOO }).success).toBe(false);
  });
});

describe('the request schemas', () => {
  it('needs an edit and a version to store an edit', () => {
    expect(PluginLayerEditRequestSchema.parse({ edit: EDITS[0], version: 0 })).toEqual({ edit: EDITS[0], version: 0 });
    expect(PluginLayerEditRequestSchema.safeParse({ edit: EDITS[0] }).success).toBe(false);
    expect(PluginLayerEditRequestSchema.safeParse({ version: 1 }).success).toBe(false);
  });

  it('needs 1 to 50 edits and a version to store a list of edits', () => {
    const body = (count: number) => ({ edits: Array.from({ length: count }, () => EDITS[0]), version: 0 });
    expect(PluginLayerEditBatchRequestSchema.parse({ edits: EDITS, version: 2 })).toEqual({ edits: EDITS, version: 2 });
    expect(PluginLayerEditBatchRequestSchema.safeParse(body(50)).success).toBe(true);
    expect(PluginLayerEditBatchRequestSchema.safeParse(body(0)).success).toBe(false);
    expect(PluginLayerEditBatchRequestSchema.safeParse(body(51)).success).toBe(false);
    expect(PluginLayerEditBatchRequestSchema.safeParse({ edits: EDITS }).success).toBe(false);
    expect(PluginLayerEditBatchRequestSchema.safeParse({ edits: [{ kind: 'install' }], version: 0 }).success).toBe(false);
  });

  it('exports the batch request schema and its limit from the package and from the schema index', () => {
    expect(root.PluginLayerEditBatchRequestSchema).toBe(PluginLayerEditBatchRequestSchema);
    expect(schemas.PluginLayerEditBatchRequestSchema).toBe(PluginLayerEditBatchRequestSchema);
    expect(root.PLUGIN_LAYER_EDIT_BATCH_MAX).toBe(50);
    expect(schemas.PLUGIN_LAYER_EDIT_BATCH_MAX).toBe(50);
  });

  it('needs a whole version that is not negative', () => {
    expect(PluginLayerVersionRequestSchema.parse({ version: 3 })).toEqual({ version: 3 });
    expect(PluginLayerVersionRequestSchema.safeParse({}).success).toBe(false);
    expect(PluginLayerVersionRequestSchema.safeParse({ version: -1 }).success).toBe(false);
    expect(PluginLayerVersionRequestSchema.safeParse({ version: 1.5 }).success).toBe(false);
  });

  it('reads the revision number of a path as a positive whole number', () => {
    expect(PluginRevisionNumberParamsSchema.parse({ number: '7' })).toEqual({ number: 7 });
    expect(PluginRevisionNumberParamsSchema.safeParse({ number: '0' }).success).toBe(false);
    expect(PluginRevisionNumberParamsSchema.safeParse({ number: 'latest' }).success).toBe(false);
    expect(PluginRevisionNumberParamsSchema.safeParse({ number: '1.5' }).success).toBe(false);
  });
});

describe('the response schemas', () => {
  it('accepts a state with a pending change set', () => {
    expect(PluginManagementStateSchema.parse(STATE)).toEqual(STATE);
  });

  it('accepts a state with no revision, no pending change set and a recovery switch', () => {
    const empty = { ...STATE, appliedRevision: null, bootedRevision: null, pending: null };
    expect(PluginManagementStateSchema.parse({ ...empty, recovery: 'off' }).recovery).toBe('off');
    expect(PluginManagementStateSchema.parse({ ...empty, recovery: 2 }).recovery).toBe(2);
  });

  it('rejects a state with an unknown management value or recovery word', () => {
    expect(PluginManagementStateSchema.safeParse({ ...STATE, management: 'on' }).success).toBe(false);
    expect(PluginManagementStateSchema.safeParse({ ...STATE, recovery: 'on' }).success).toBe(false);
  });

  it('accepts a check result and needs its four fields', () => {
    const result = { ok: false, errors: ['bind: no plugin provides hydraos/geocoder/v1'], warnings: [], version: 2 };
    expect(PluginCheckResultSchema.parse(result)).toEqual(result);
    expect(PluginCheckResultSchema.safeParse({ ok: true }).success).toBe(false);
    expect(PluginCheckResultSchema.safeParse({ ok: true, errors: [], warnings: [] }).success).toBe(false);
  });

  it('accepts a revision list, with an author that can be null', () => {
    const revision = { number: 4, authorEmail: null, appliedAt: '2026-01-01T00:00:00.000Z', changes: [CHANGE] };
    expect(PluginRevisionListSchema.parse({ revisions: [revision] })).toEqual({ revisions: [revision] });
    expect(PluginRevisionListSchema.safeParse({ revisions: [{ ...revision, number: '4' }] }).success).toBe(false);
  });
});

describe('pluginManagementRoutes', () => {
  const names = Object.keys(pluginManagementRoutes);

  it('has eight routes, each in the hub contract', () => {
    expect(names).toHaveLength(8);
    for (const name of names) expect(contract).toHaveProperty(name);
  });

  it.each(Object.entries(pluginManagementRoutes))(
    '%s is internal and has a summary and a description',
    (_name, route) => {
      expect(route.metadata).toEqual({ visibility: 'internal' });
      expect(route.summary).toBeTruthy();
      expect(route.description).toBeTruthy();
      expect(route.path.startsWith('/plugins/management')).toBe(true);
    },
  );

  it.each(STATE_ROUTES)('%s answers the management state', (name) => {
    expect(pluginManagementRoutes[name].responses[200]).toBe(PluginManagementStateSchema);
  });

  it.each(WRITE_ROUTES)('%s states the 400, 404 and 409 answers', (name) => {
    expect(Object.keys(pluginManagementRoutes[name].responses)).toEqual(['200', '400', '401', '403', '404', '409']);
  });

  it.each([
    ['addPluginLayerEdit', '/plugins/management/pending/edits'],
    ['addPluginLayerEdits', '/plugins/management/pending/edits/batch'],
    ['discardPluginLayerPending', '/plugins/management/pending/discard'],
    ['checkPluginLayerPending', '/plugins/management/pending/check'],
    ['applyPluginLayerPending', '/plugins/management/pending/apply'],
    ['rollbackPluginRevision', '/plugins/management/revisions/:number/rollback'],
  ] as const)('%s is a POST on %s', (name, path) => {
    expect(pluginManagementRoutes[name].method).toBe('POST');
    expect(pluginManagementRoutes[name].path).toBe(path);
  });

  it.each(VERSION_ROUTES)('%s takes the version in its body', (name) => {
    expect(pluginManagementRoutes[name].body).toBe(PluginLayerVersionRequestSchema);
  });

  it('answers the check result and the revision list on their routes', () => {
    expect(pluginManagementRoutes.checkPluginLayerPending.responses[200]).toBe(PluginCheckResultSchema);
    expect(pluginManagementRoutes.listPluginRevisions.responses[200]).toBe(PluginRevisionListSchema);
    expect(pluginManagementRoutes.addPluginLayerEdit.body).toBe(PluginLayerEditRequestSchema);
    expect(pluginManagementRoutes.addPluginLayerEdits.body).toBe(PluginLayerEditBatchRequestSchema);
    expect(pluginManagementRoutes.rollbackPluginRevision.pathParams).toBe(PluginRevisionNumberParamsSchema);
  });
});
