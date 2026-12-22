// PluginManagementService against the in-memory store, a context double and a stubbed plugin registry.
// The schemas of the registry come from the cjs build of zod, as each plugin package loads it.
import { secretSetting } from '@hydrahost/plugin-sdk';
import { pluginLayerDocumentSchema } from '@hydrahost/plugins-config';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PluginLayerChangeSchema, PluginLayerDocumentSchema, type PluginLayerEdit } from '@repo/api-client';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { AuthType } from '../../auth/identity-context';
import { ContextService } from '../../common/context/context.service';
import { PLUGIN_LAYER_STORE } from '../plugin-layer-store';
import { InMemoryPluginLayerStore } from './in-memory-plugin-layer-store';
import { PluginManagementService } from '../plugin-management.service';

const { z }: typeof import('zod') = createRequire(__filename)('zod');

const HELLO = '@hydrahost/plugin-hello-world';
const GEOCODER = 'hydraos/geocoder/v1';

const NO_SCHEMA = '@hydrahost/plugin-no-schema';
const WRAPPED = '@hydrahost/plugin-wrapped-schema';
const PLAIN = '@hydrahost/plugin-plain-schema';

const registry = vi.hoisted(
  (): { management: string; revision: number | undefined; snapshotRead: boolean; check: Mock; entries: unknown[] } => ({
    management: 'full',
    revision: undefined,
    snapshotRead: true,
    check: vi.fn(),
    entries: [],
  }),
);

vi.mock('@hydrahost/plugins-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hydrahost/plugins-config')>();
  return {
    ...actual,
    get pluginManagement() {
      return registry.management;
    },
    get databaseLayerRevision() {
      return registry.revision;
    },
    get layerSnapshotRead() {
      return registry.snapshotRead;
    },
    get default() {
      return registry.entries;
    },
    pluginStatus: {
      ...actual.pluginStatus,
      plugins: [
        { id: 'hello-world', package: '@hydrahost/plugin-hello-world' },
        { id: 'no-schema', package: '@hydrahost/plugin-no-schema' },
        { id: 'wrapped-schema', package: '@hydrahost/plugin-wrapped-schema' },
        { id: 'plain-schema', package: '@hydrahost/plugin-plain-schema' },
      ],
    },
    checkPluginsConfig: registry.check,
  };
});

registry.entries = [
  {
    plugin: {
      id: 'hello-world',
      configSchema: z.object({
        greeting: z.string().optional(),
        level: z.number().optional(),
        mode: z.enum(['fast', 'safe']).optional(),
        contact: z.string().email().optional(),
        token: secretSetting(z.string().optional()),
        endpoint: z.string().url().optional(),
        extras: z.record(z.unknown()).optional(),
      }),
    },
  },
  { plugin: { id: 'no-schema' } },
  { plugin: { id: 'wrapped-schema', configSchema: z.object({ greeting: z.string().optional() }).default({}) } },
  { plugin: { id: 'plain-schema', configSchema: z.object({ greeting: z.string().optional() }) } },
];

function replaceWith(settings: Record<string, unknown>, name = HELLO): PluginLayerEdit {
  return {
    kind: 'replace',
    document: { plugins: [{ package: name, settings }], bind: {}, prefer: {}, grants: {} },
  };
}

function setting(key: string, value: unknown, name = HELLO): PluginLayerEdit {
  return { kind: 'setting', package: name, key, value };
}

const ENABLE: PluginLayerEdit = { kind: 'enabled', package: HELLO, value: false };
const GRANT: PluginLayerEdit = { kind: 'grant', pluginId: 'hello-world', item: 'db:full', granted: true };

function contextDouble() {
  return {
    identity: { authType: AuthType.Session },
    isStaff: false,
    isOperatorAudience: true,
    email: 'owner@example.com',
    granted: new Set(['plugin-config:write', 'plugin-grants:write']),
    requireOperatorAudience() {
      if (!this.isOperatorAudience) throw new ForbiddenException('operator audience');
    },
    hasPermission(resource: string, action: string) {
      return this.granted.has(`${resource}:${action}`);
    },
    requireOperatorPermission(resource: string, action: string) {
      if (!this.isOperatorAudience) throw new ForbiddenException('Operator access required');
      if (!this.hasPermission(resource, action)) throw new ForbiddenException('missing permission');
    },
    buildAuditPayload: vi.fn(() => ({
      triggeredBy: 'user-1',
      triggeredByEmail: 'owner@example.com',
      organizationId: 'org-1',
    })),
  };
}

async function setup() {
  const store = new InMemoryPluginLayerStore();
  const context = contextDouble();
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const moduleRef = await Test.createTestingModule({
    providers: [
      PluginManagementService,
      { provide: PLUGIN_LAYER_STORE, useValue: store },
      { provide: ContextService, useValue: context },
      { provide: `LoggerService${PluginManagementService.name}`, useValue: logger },
    ],
  }).compile();
  return { service: moduleRef.get(PluginManagementService), store, context, logger };
}

type Harness = Awaited<ReturnType<typeof setup>>;

const WRITES: [string, (service: PluginManagementService) => Promise<unknown>][] = [
  ['edit', (service) => service.edit(ENABLE, 0)],
  ['editBatch', (service) => service.editBatch([ENABLE], 0)],
  ['discard', (service) => service.discard(0)],
  ['check', (service) => service.check()],
  ['apply', (service) => service.apply(0)],
  ['rollback', (service) => service.rollback(1, 0)],
];

const versionOf = (harness: Harness) => harness.store.pendingVersion();

async function applyOne(harness: Harness, edit: PluginLayerEdit = ENABLE) {
  const edited = await harness.service.edit(edit, await versionOf(harness));
  return harness.service.apply(edited.pending.version);
}

describe('PluginManagementService', () => {
  let harness: Harness;

  beforeEach(async () => {
    registry.management = 'full';
    registry.revision = undefined;
    registry.snapshotRead = true;
    registry.check.mockReset().mockReturnValue({ ok: true, errors: [], warnings: [] });
    harness = await setup();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  describe('write guards', () => {
    it.each(WRITES)('answers 404 for %s when management is off, before any other check', async (_name, write) => {
      registry.management = 'off';
      harness.context.identity = { authType: AuthType.ApiKey };
      harness.context.isStaff = true;

      await expect(write(harness.service)).rejects.toBeInstanceOf(NotFoundException);
    });

    it.each(WRITES)('refuses %s for an api key that holds both permissions', async (_name, write) => {
      harness.context.identity = { authType: AuthType.ApiKey };

      await expect(write(harness.service)).rejects.toThrow('This action needs a signed-in session');
      expect(await harness.store.pending()).toBeNull();
    });

    it.each(WRITES)('refuses %s for staff that hold both permissions', async (_name, write) => {
      harness.context.isStaff = true;

      await expect(write(harness.service)).rejects.toThrow('Operator access required');
      expect(await harness.store.pending()).toBeNull();
    });

    it('names the session before the staff refusal for a staff api key', async () => {
      harness.context.identity = { authType: AuthType.ApiKey };
      harness.context.isStaff = true;

      await expect(harness.service.edit(ENABLE, 0)).rejects.toThrow('This action needs a signed-in session');
    });

    it.each(WRITES)('refuses %s for a caller outside the operator audience', async (_name, write) => {
      harness.context.isOperatorAudience = false;

      await expect(write(harness.service)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it.each(WRITES)('refuses %s without plugin-config:write', async (_name, write) => {
      harness.context.granted = new Set(['plugin-grants:write']);

      await expect(write(harness.service)).rejects.toThrow('missing permission');
      expect(await harness.store.pending()).toBeNull();
    });

    it('refuses a grant edit without plugin-grants:write and stores nothing', async () => {
      harness.context.granted = new Set(['plugin-config:write']);

      await expect(harness.service.edit(GRANT, 0)).rejects.toThrow('missing permission');
      expect(await harness.store.pending()).toBeNull();
    });

    it('refuses a rollback without plugin-grants:write', async () => {
      await applyOne(harness);
      harness.context.granted = new Set(['plugin-config:write']);

      await expect(harness.service.rollback(1, 0)).rejects.toThrow('missing permission');
    });

    it('refuses a replace edit without plugin-grants:write', async () => {
      harness.context.granted = new Set(['plugin-config:write']);
      const replace: PluginLayerEdit = {
        kind: 'replace',
        document: { plugins: [], bind: {}, prefer: {}, grants: { 'hello-world': ['db:full'] } },
      };

      await expect(harness.service.edit(replace, 0)).rejects.toThrow('missing permission');
    });

    describe('a setting of a plugin that holds a secret', () => {
      const ENDPOINT = setting('endpoint', 'https://api.example.test/v2');
      const REMOVE_ENDPOINT: PluginLayerEdit = { kind: 'setting', package: HELLO, key: 'endpoint', remove: true };

      beforeEach(() => {
        harness.context.granted = new Set(['plugin-config:write']);
      });

      it.each([
        ['set', ENDPOINT],
        ['removal', REMOVE_ENDPOINT],
      ])('refuses a %s without plugin-grants:write and names the permission', async (_name, edit) => {
        const refusal = await harness.service.edit(edit, 0).catch((error: unknown) => error);

        expect(refusal).toBeInstanceOf(ForbiddenException);
        expect(String(refusal)).toContain('plugin-grants:write');
        expect(String(refusal)).toContain('holds a secret');
        expect(await harness.store.pending()).toBeNull();
      });

      it('routes the permission check through the operator permission gate', async () => {
        harness.context.granted = new Set(['plugin-config:write', 'plugin-grants:write']);
        const gate = vi.spyOn(harness.context, 'requireOperatorPermission');

        await harness.service.edit(ENDPOINT, 0);

        expect(gate).toHaveBeenCalledWith('plugin-grants', 'write');
      });

      it('records the refused permission through the same gate', async () => {
        const gate = vi.spyOn(harness.context, 'requireOperatorPermission');

        await expect(harness.service.edit(ENDPOINT, 0)).rejects.toThrow('holds a secret');

        expect(gate).toHaveBeenCalledWith('plugin-grants', 'write');
      });

      it('refuses the batch route the same way', async () => {
        await expect(harness.service.editBatch([setting('greeting', 'Hi'), ENDPOINT], 0)).rejects.toThrow(
          'plugin-grants:write',
        );
        expect(await harness.store.pending()).toBeNull();
      });

      it.each([
        ['string', setting('greeting', 'Hi')],
        ['number', setting('level', 3)],
        ['enum', setting('mode', 'safe')],
      ])('refuses a plain %s setting without plugin-grants:write the same way', async (_kind, edit) => {
        const refusal = await harness.service.edit(edit, 0).catch((error: unknown) => error);

        expect(refusal).toBeInstanceOf(ForbiddenException);
        expect(String(refusal)).toContain('plugin-grants:write');
        expect(String(refusal)).toContain('holds a secret');
        expect(await harness.store.pending()).toBeNull();
      });

      it('accepts a plain string setting with plugin-grants:write', async () => {
        harness.context.granted = new Set(['plugin-config:write', 'plugin-grants:write']);

        const state = await harness.service.edit(setting('greeting', 'Hi'), 0);

        expect(state.pending?.edits).toHaveLength(1);
      });

      it('accepts a setting of a plugin with no secret with plugin-config:write', async () => {
        const state = await harness.service.edit(setting('greeting', 'Hi', PLAIN), 0);

        expect(state.pending?.edits).toHaveLength(1);
      });

      it('accepts the endpoint with plugin-grants:write', async () => {
        harness.context.granted = new Set(['plugin-config:write', 'plugin-grants:write']);

        const state = await harness.service.edit(ENDPOINT, 0);

        expect(state.pending?.edits).toHaveLength(1);
      });

      it('refuses an apply of a pending endpoint edit that another editor stored', async () => {
        await harness.store.savePending(
          { baseRevision: null, edits: [{ edit: ENDPOINT, authorEmail: 'other@example.com' }] },
          await versionOf(harness),
        );

        await expect(harness.service.apply((await harness.store.pending())?.version ?? 0)).rejects.toThrow(
          'plugin-grants:write',
        );
        expect(await harness.store.latestRevision()).toBeNull();
      });
    });
  });

  describe('edit', () => {
    it('stores an edit and returns the diff', async () => {
      const state = await harness.service.edit(ENABLE, await versionOf(harness));

      expect(state.pending).toEqual({
        version: 1,
        baseRevision: null,
        edits: [ENABLE],
        changes: [
          { area: 'enabled', subject: HELLO, after: false },
        ],
        authors: ['owner@example.com'],
      });
      expect(state.appliedRevision).toBeNull();
    });

    it('answers 409 for a stale version', async () => {
      await harness.service.edit(ENABLE, await versionOf(harness));

      await expect(harness.service.edit(GRANT, 0)).rejects.toBeInstanceOf(ConflictException);
      await expect(harness.service.discard(7)).rejects.toBeInstanceOf(ConflictException);
      await expect(harness.service.apply(0)).rejects.toBeInstanceOf(ConflictException);
      expect((await harness.store.pending())?.edits).toHaveLength(1);
    });

    it('answers 409 for the version of a set that was applied, also when a newer set exists', async () => {
      const first = await harness.service.edit(ENABLE, await versionOf(harness));
      await harness.service.apply(first.pending.version);

      await expect(harness.service.edit(GRANT, first.pending.version)).rejects.toBeInstanceOf(ConflictException);

      const second = await harness.service.edit(GRANT, await versionOf(harness));

      expect(second.pending.version).toBeGreaterThan(first.pending.version);
      await expect(harness.service.edit(ENABLE, first.pending.version)).rejects.toBeInstanceOf(ConflictException);
      await expect(harness.service.discard(first.pending.version)).rejects.toBeInstanceOf(ConflictException);
      await expect(harness.service.apply(first.pending.version)).rejects.toBeInstanceOf(ConflictException);
      await expect(harness.service.rollback(1, first.pending.version)).rejects.toBeInstanceOf(ConflictException);
      expect((await harness.store.pending())?.edits).toEqual([{ edit: GRANT, authorEmail: 'owner@example.com' }]);
    });

    it('answers 409 for the version of a set that was discarded, also when a newer set exists', async () => {
      const first = await harness.service.edit(ENABLE, await versionOf(harness));
      const discarded = await harness.service.discard(first.pending.version);

      expect(discarded.pending).toBeNull();
      await expect(harness.service.edit(GRANT, first.pending.version)).rejects.toBeInstanceOf(ConflictException);

      const second = await harness.service.edit(GRANT, await versionOf(harness));

      expect(second.pending.version).toBeGreaterThan(first.pending.version);
      await expect(harness.service.edit(ENABLE, first.pending.version)).rejects.toBeInstanceOf(ConflictException);
      await expect(harness.service.discard(first.pending.version)).rejects.toBeInstanceOf(ConflictException);
      await expect(harness.service.apply(first.pending.version)).rejects.toBeInstanceOf(ConflictException);
      expect((await harness.store.pending())?.edits).toHaveLength(1);
    });

    it('answers 409 for a page that read the cleared version before another operator applied a set', async () => {
      await applyOne(harness);
      const stale = (await harness.service.getState()).pendingVersion;
      await applyOne(harness, GRANT);

      await expect(harness.service.edit(ENABLE, stale)).rejects.toBeInstanceOf(ConflictException);
      await expect(harness.service.edit(ENABLE, 0)).rejects.toBeInstanceOf(ConflictException);
      await expect(harness.service.rollback(1, stale)).rejects.toBeInstanceOf(ConflictException);
      expect(await harness.store.pending()).toBeNull();
    });

    it('takes an edit that names the version of the cleared set that the state returned', async () => {
      await applyOne(harness);
      const { pendingVersion } = await harness.service.getState();

      await expect(harness.service.edit(GRANT, pendingVersion)).resolves.toMatchObject({
        pending: { version: pendingVersion + 1 },
      });
    });

    it('answers 409 for a rollback with a stale version', async () => {
      await applyOne(harness);
      await harness.service.edit(GRANT, await versionOf(harness));

      await expect(harness.service.rollback(1, 0)).rejects.toBeInstanceOf(ConflictException);
    });

    it('refuses an edit of a value that an overlay variable sets and names the variable', async () => {
      vi.stubEnv('HYDRAOS_PLUGIN_HELLO_WORLD_ENABLED', 'true');
      vi.stubEnv('HYDRAOS_PLUGIN_HELLO_WORLD_SETTINGS', '{"greeting":"from-the-env"}');
      const setting: PluginLayerEdit = { kind: 'setting', package: HELLO, key: 'greeting', value: 'Hi' };

      await expect(harness.service.edit(ENABLE, await versionOf(harness))).rejects.toThrow(
        'The environment variable HYDRAOS_PLUGIN_HELLO_WORLD_ENABLED sets this value. Change the variable to change the value.',
      );
      const refusal = await harness.service.edit(setting, await versionOf(harness)).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(String(refusal)).toContain('HYDRAOS_PLUGIN_HELLO_WORLD_SETTINGS');
      expect(String(refusal)).not.toContain('from-the-env');
      await expect(
        harness.service.edit({ kind: 'setting', package: HELLO, key: 'other', value: 1 }, await versionOf(harness)),
      ).resolves.toMatchObject({ pending: { version: 1 } });
    });

    it('refuses a grant edit of an item that a GRANTS variable names, and takes another item', async () => {
      vi.stubEnv('HYDRAOS_PLUGIN_HELLO_WORLD_GRANTS', 'db:full');
      const message =
        'The environment variable HYDRAOS_PLUGIN_HELLO_WORLD_GRANTS sets this value. Change the variable to change the value.';

      await expect(harness.service.edit(GRANT, await versionOf(harness))).rejects.toThrow(message);
      await expect(harness.service.edit({ ...GRANT, granted: false }, await versionOf(harness))).rejects.toBeInstanceOf(BadRequestException);
      expect(await harness.store.pending()).toBeNull();
      await expect(harness.service.edit({ ...GRANT, item: 'gate:export' }, await versionOf(harness))).resolves.toMatchObject({
        pending: { version: 1 },
      });
    });

    it.each([
      ['enable state', 'HYDRAOS_PLUGIN_HELLO_WORLD_ENABLED', 'true', { enabled: false, settings: {} }, {}],
      ['setting', 'HYDRAOS_PLUGIN_HELLO_WORLD_SETTINGS', '{"greeting":"x"}', { settings: { greeting: 'Hi' } }, {}],
      ['grant', 'HYDRAOS_PLUGIN_HELLO_WORLD_GRANTS', 'db:full', { settings: {} }, { 'hello-world': ['db:full'] }],
    ])('refuses a replace edit that changes a locked %s and names the variable', async (_name, variable, raw, entry, grants) => {
      vi.stubEnv(variable, raw);
      const replace: PluginLayerEdit = {
        kind: 'replace',
        document: { plugins: [{ package: HELLO, ...entry }], bind: {}, prefer: {}, grants },
      };

      await expect(harness.service.edit(replace, await versionOf(harness))).rejects.toThrow(
        `The environment variable ${variable} sets this value. Change the variable to change the value.`,
      );
      expect(await harness.store.pending()).toBeNull();
    });

    it('takes a replace edit that changes no locked value', async () => {
      vi.stubEnv('HYDRAOS_PLUGIN_HELLO_WORLD_ENABLED', 'true');
      vi.stubEnv('HYDRAOS_PLUGIN_HELLO_WORLD_GRANTS', 'db:full');
      const replace: PluginLayerEdit = {
        kind: 'replace',
        document: {
          plugins: [{ package: HELLO, settings: { greeting: 'Hi' } }],
          bind: {},
          prefer: {},
          grants: { 'hello-world': ['gate:export'] },
        },
      };

      await expect(harness.service.edit(replace, await versionOf(harness))).resolves.toMatchObject({ pending: { version: 1 } });
    });

    it('refuses a rollback that changes a locked value, and takes it when the variable is gone', async () => {
      await applyOne(harness);
      await applyOne(harness, GRANT);
      vi.stubEnv('HYDRAOS_PLUGIN_HELLO_WORLD_GRANTS', 'db:full');

      await expect(harness.service.rollback(1, await versionOf(harness))).rejects.toThrow(
        'The environment variable HYDRAOS_PLUGIN_HELLO_WORLD_GRANTS sets this value. Change the variable to change the value.',
      );
      expect(await harness.store.pending()).toBeNull();

      vi.stubEnv('HYDRAOS_PLUGIN_HELLO_WORLD_GRANTS', '');

      await expect(harness.service.rollback(1, await versionOf(harness))).resolves.toMatchObject({ pending: { baseRevision: 2 } });
    });

    it('lists one lock per item of a GRANTS variable, with the plugin id as the subject', async () => {
      vi.stubEnv('HYDRAOS_PLUGIN_HELLO_WORLD_ENABLED', 'false');
      vi.stubEnv('HYDRAOS_PLUGIN_HELLO_WORLD_GRANTS', 'db:full,gate:export');

      const state = await harness.service.getState();

      expect(state.locks).toEqual([
        { area: 'enabled', subject: HELLO, source: 'HYDRAOS_PLUGIN_HELLO_WORLD_ENABLED' },
        { area: 'grant', subject: 'hello-world', key: 'db:full', source: 'HYDRAOS_PLUGIN_HELLO_WORLD_GRANTS' },
        { area: 'grant', subject: 'hello-world', key: 'gate:export', source: 'HYDRAOS_PLUGIN_HELLO_WORLD_GRANTS' },
      ]);
    });

    it('lists the locks with the variable name and no value', async () => {
      vi.stubEnv('HYDRAOS_PLUGIN_HELLO_WORLD_SETTINGS', '{"greeting":"from-the-env"}');

      const state = await harness.service.getState();

      expect(state.locks).toEqual([
        { area: 'setting', subject: HELLO, key: 'greeting', source: 'HYDRAOS_PLUGIN_HELLO_WORLD_SETTINGS' },
      ]);
    });

    it('answers 400 with no value in the message for an edit that the layer schema refuses', async () => {
      const bad: PluginLayerEdit = { kind: 'grant', pluginId: 'hello-world', item: 'secret-value', granted: true };

      const refusal = await harness.service.edit(bad, await versionOf(harness)).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(String(refusal)).not.toContain('secret-value');
      expect(await harness.store.pending()).toBeNull();
    });

    it('answers 400 and stores nothing for a replace edit that lists a package twice', async () => {
      const entry = { package: HELLO, settings: {} };
      const replace: PluginLayerEdit = {
        kind: 'replace',
        document: { plugins: [entry, entry], bind: {}, prefer: {}, grants: {} },
      };

      await expect(harness.service.edit(replace, await versionOf(harness))).rejects.toBeInstanceOf(BadRequestException);
      expect(await harness.store.pending()).toBeNull();
    });

    it('answers 400 and stores nothing for a setting edit with no value and no remove', async () => {
      const bad: PluginLayerEdit = { kind: 'setting', package: HELLO, key: 'greeting' };

      await expect(harness.service.edit(bad, await versionOf(harness))).rejects.toBeInstanceOf(BadRequestException);
      expect(await harness.store.pending()).toBeNull();
    });

    it('answers 400 and keeps the plain binding for a keyed bind removal on it', async () => {
      await applyOne(harness, { kind: 'bind', contract: GEOCODER, plugin: 'google-maps' });
      const version = (await harness.store.pending())?.version ?? 0;

      await expect(
        harness.service.edit({ kind: 'bind', contract: GEOCODER, key: 'X', plugin: null }, version),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect((await harness.service.getState()).layer.bind).toEqual({ [GEOCODER]: 'google-maps' });
    });

    it('discards the pending set', async () => {
      const edited = await harness.service.edit(ENABLE, await versionOf(harness));

      const state = await harness.service.discard(edited.pending.version);

      expect(state.pending).toBeNull();
    });
  });

  describe('audit log', () => {
    const SECRET = 'value-that-must-not-print';

    it('logs the area, subject and key of an added edit and never its value', async () => {
      const edit: PluginLayerEdit = { kind: 'setting', package: HELLO, key: 'greeting', value: SECRET };

      await harness.service.edit(edit, await versionOf(harness));

      expect(harness.context.buildAuditPayload).toHaveBeenCalledOnce();
      expect(harness.logger.log).toHaveBeenCalledExactlyOnceWith(
        `Plugin config edit added | targets=setting:${HELLO}:greeting | actor=owner@example.com (user-1)`,
      );
      expect(JSON.stringify(harness.logger.log.mock.calls)).not.toContain(SECRET);
    });

    it('names the contract of a bind edit and the plugin and item of a grant edit', async () => {
      await harness.service.edit({ kind: 'bind', contract: GEOCODER, plugin: 'google-maps' }, 0);
      await harness.service.edit(GRANT, 1);

      expect(harness.logger.log.mock.calls.map(([line]) => line)).toEqual([
        `Plugin config edit added | targets=bind:${GEOCODER} | actor=owner@example.com (user-1)`,
        'Plugin config edit added | targets=grant:hello-world:db:full | actor=owner@example.com (user-1)',
      ]);
    });

    it('logs the targets of each pending edit that a discard drops', async () => {
      await harness.service.edit(ENABLE, 0);
      await harness.service.edit(GRANT, 1);
      harness.logger.log.mockClear();

      await harness.service.discard(2);

      expect(harness.logger.log).toHaveBeenCalledExactlyOnceWith(
        `Plugin config pending changes discarded | targets=enabled:${HELLO},grant:hello-world:db:full | actor=owner@example.com (user-1)`,
      );
    });

    it('logs nothing for an edit that the store refuses', async () => {
      await harness.service.edit(ENABLE, 0);
      harness.logger.log.mockClear();

      await expect(harness.service.edit(GRANT, 0)).rejects.toBeInstanceOf(ConflictException);
      await expect(harness.service.discard(7)).rejects.toBeInstanceOf(ConflictException);

      expect(harness.logger.log).not.toHaveBeenCalled();
    });
  });

  describe('editBatch', () => {
    it('stores the edits in order as one step of the version', async () => {
      const first = await harness.service.edit(ENABLE, 0);

      const state = await harness.service.editBatch([setting('greeting', 'Hi'), setting('level', 3)], 1);

      expect(first.pending?.version).toBe(1);
      expect(state.pending?.version).toBe(2);
      expect(state.pending?.edits).toEqual([ENABLE, setting('greeting', 'Hi'), setting('level', 3)]);
      expect(state.pending?.authors).toEqual(['owner@example.com']);
    });

    it('lets a later edit of the list build on an earlier one', async () => {
      const state = await harness.service.editBatch(
        [setting('greeting', 'Hi'), { kind: 'setting', package: HELLO, key: 'greeting', remove: true }, ENABLE],
        0,
      );

      expect(state.pending?.changes).toEqual([{ area: 'enabled', subject: HELLO, after: false }]);
    });

    it('stores nothing and names the position and the subject when an edit in the middle is refused', async () => {
      const refusal = await harness.service
        .editBatch([ENABLE, setting('level', 'not-a-number'), setting('greeting', 'Hi')], 0)
        .catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(String(refusal)).toContain(`Edit 2 (setting level of ${HELLO}) is refused: `);
      expect(String(refusal)).toContain(`Setting level of ${HELLO} needs a number value.`);
      expect(String(refusal)).not.toContain('not-a-number');
      expect(await harness.store.pending()).toBeNull();
    });

    it('keeps the stored set and its version when an edit of the list is refused', async () => {
      await harness.service.edit(ENABLE, 0);

      await expect(harness.service.editBatch([GRANT, setting('level', true)], 1)).rejects.toThrow('Edit 2 (');
      expect(await harness.store.pending()).toMatchObject({
        version: 1,
        edits: [{ edit: ENABLE, authorEmail: 'owner@example.com' }],
      });
    });

    it('names the position of an edit that the layer schema refuses, with no grant item in the message', async () => {
      const bad: PluginLayerEdit = { kind: 'grant', pluginId: 'hello-world', item: 'secret-value', granted: true };

      const refusal = await harness.service.editBatch([ENABLE, bad], 0).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(String(refusal)).toContain('Edit 2 (grant of hello-world) is refused: ');
      expect(String(refusal)).not.toContain('secret-value');
      expect(await harness.store.pending()).toBeNull();
    });

    it('names the position of an edit of a value that a variable sets', async () => {
      vi.stubEnv('HYDRAOS_PLUGIN_HELLO_WORLD_ENABLED', 'true');

      await expect(harness.service.editBatch([setting('greeting', 'Hi'), ENABLE], 0)).rejects.toThrow(
        `Edit 2 (enabled state of ${HELLO}) is refused: The environment variable HYDRAOS_PLUGIN_HELLO_WORLD_ENABLED sets this value.`,
      );
      expect(await harness.store.pending()).toBeNull();
    });

    it('answers 409 for a stale version and stores nothing more', async () => {
      await harness.service.edit(ENABLE, 0);

      await expect(harness.service.editBatch([setting('greeting', 'Hi'), GRANT], 0)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect((await harness.store.pending())?.edits).toHaveLength(1);
    });

    it.each([
      ['first', [GRANT, ENABLE]],
      ['last', [ENABLE, setting('greeting', 'Hi'), GRANT]],
    ])('refuses a list whose %s edit is a grant edit without plugin-grants:write', async (_name, edits) => {
      harness.context.granted = new Set(['plugin-config:write']);

      await expect(harness.service.editBatch(edits, 0)).rejects.toThrow('missing permission');
      expect(await harness.store.pending()).toBeNull();
    });

    it('takes a list with no grant edit from a caller without plugin-grants:write', async () => {
      harness.context.granted = new Set(['plugin-config:write']);

      await expect(harness.service.editBatch([ENABLE, setting('greeting', 'Hi', PLAIN)], 0)).resolves.toMatchObject({
        pending: { version: 1 },
      });
    });

    it('refuses an empty list', async () => {
      await expect(harness.service.editBatch([], 0)).rejects.toBeInstanceOf(BadRequestException);
      expect(await harness.store.pending()).toBeNull();
    });

    it('logs one line with the targets of each edit of the list and no value', async () => {
      await harness.service.editBatch([ENABLE, setting('greeting', 'Hi')], 0);

      expect(harness.logger.log).toHaveBeenCalledExactlyOnceWith(
        `Plugin config edit added | targets=enabled:${HELLO},setting:${HELLO}:greeting | actor=owner@example.com (user-1)`,
      );
    });
  });

  describe('the setting value check of an edit', () => {
    it.each([
      ['a number', 'level', 'forty-two', 'needs a number value'],
      ['a string', 'greeting', 7, 'needs a string value'],
      ['an enum', 'mode', 'reckless', 'needs an enum value, one of: fast, safe'],
    ])('refuses a wrong value for %s setting with the kind and without the value', async (_name, key, value, text) => {
      const refusal = await harness.service.edit(setting(key, value), 0).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(String(refusal)).toContain(`Setting ${key} of ${HELLO} ${text}.`);
      expect(String(refusal)).not.toContain(String(value));
      expect(await harness.store.pending()).toBeNull();
    });

    it('refuses a value for a secret key and keeps the value out of the message', async () => {
      const refusal = await harness.service.edit(setting('token', 'hunter2'), 0).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(String(refusal)).toContain(
        `Setting token of ${HELLO} is treated as a secret, and the plugin manager does not store a secret.`,
      );
      expect(String(refusal)).not.toContain('hunter2');
      expect(await harness.store.pending()).toBeNull();
    });

    it('refuses a value for a key of a type that the hub cannot look into, as a secret', async () => {
      await expect(harness.service.edit(setting('extras', { note: 'plain' }), 0)).rejects.toThrow(
        `Setting extras of ${HELLO} is treated as a secret, and the plugin manager does not store a secret.`,
      );
      expect(await harness.store.pending()).toBeNull();
    });

    it('says that the schema refuses a value of the right type that fails a check of its key', async () => {
      const refusal = await harness.service.edit(setting('contact', 'hunter2'), 0).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(String(refusal)).toContain(
        `Setting contact of ${HELLO} has a value that the settings schema of the plugin refuses.`,
      );
      expect(String(refusal)).not.toContain('hunter2');
    });

    it('refuses each value for a plugin whose schema has no object shape that the hub can read', async () => {
      await expect(harness.service.edit(setting('greeting', 'Hi', WRAPPED), 0)).rejects.toThrow(
        `Setting greeting of ${WRAPPED} cannot be checked against the settings schema of the plugin.`,
      );
      expect(await harness.store.pending()).toBeNull();
    });

    it('answers the single route with the plain message and no position of the edit', async () => {
      const refusal = await harness.service.edit(setting('level', 'text'), 0).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(refusal).toHaveProperty('message', `Setting level of ${HELLO} needs a number value.`);
      expect(String(refusal)).not.toContain('Edit 1');
    });

    it('takes a value that fits the schema of its key', async () => {
      const state = await harness.service.editBatch(
        [setting('greeting', 'Hi'), setting('level', 3), setting('mode', 'safe')],
        0,
      );

      expect(state.pending?.edits).toHaveLength(3);
    });

    it.each([
      ['a key that the schema does not hold', setting('other', { any: ['shape'] })],
      ['a plugin with no config schema', setting('level', 'text', NO_SCHEMA)],
      ['a package that is not installed', setting('level', 'text', '@example/plugin-absent')],
    ])('takes a value for %s', async (_name, edit) => {
      await expect(harness.service.edit(edit, 0)).resolves.toMatchObject({ pending: { version: 1 } });
    });

    it('does not check the value of a remove edit', async () => {
      const remove: PluginLayerEdit = { kind: 'setting', package: HELLO, key: 'token', value: 'hunter2', remove: true };

      await expect(harness.service.edit(remove, 0)).resolves.toMatchObject({ pending: { version: 1 } });
    });

    it('refuses a replace edit on the single route that sets a secret key, with no value in the message', async () => {
      const refusal = await harness.service
        .edit(replaceWith({ greeting: 'Hi', token: 'hunter2' }), 0)
        .catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(refusal).toHaveProperty(
        'message',
        `Setting token of ${HELLO} is treated as a secret, and the plugin manager does not store a secret.`,
      );
      expect(String(refusal)).not.toContain('hunter2');
      expect(await harness.store.pending()).toBeNull();
    });

    it('refuses a replace edit in a list that sets a secret key, and names its position', async () => {
      const refusal = await harness.service
        .editBatch([ENABLE, replaceWith({ token: 'hunter2' })], 0)
        .catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(String(refusal)).toContain(
        `Edit 2 (replacement of the layer) is refused: Setting token of ${HELLO} is treated as a secret`,
      );
      expect(String(refusal)).not.toContain('hunter2');
      expect(await harness.store.pending()).toBeNull();
    });

    it('refuses a replace edit that changes a setting to a value of the wrong type', async () => {
      await harness.service.edit(setting('level', 3), 0);

      await expect(harness.service.edit(replaceWith({ level: 'text' }), 1)).rejects.toThrow(
        `Setting level of ${HELLO} needs a number value.`,
      );
      expect((await harness.store.pending())?.edits).toHaveLength(1);
    });

    it('takes a replace edit whose settings fit, and one that only removes a setting', async () => {
      const set = await harness.service.edit(replaceWith({ greeting: 'Hi', level: 3 }), 0);

      const removed = await harness.service.edit(replaceWith({ greeting: 'Hi' }), set.pending?.version ?? 0);

      expect(removed.pending?.edits).toHaveLength(2);
    });

    it('takes a replace edit that keeps a setting of the draft unchanged, whatever its value', async () => {
      const first = await harness.service.edit(setting('other', { any: 'shape' }), 0);

      await expect(
        harness.service.edit(replaceWith({ other: { any: 'shape' }, greeting: 'Hi' }), first.pending?.version ?? 0),
      ).resolves.toMatchObject({ pending: { version: 2 } });
    });

    it('prepares a rollback to a revision that holds a secret key, with no setting value check', async () => {
      const stored = { plugins: [{ package: HELLO, settings: { token: 'stored' } }], bind: {}, prefer: {}, grants: {} };
      const seeded = await harness.store.savePending(
        { baseRevision: null, edits: [{ edit: ENABLE, authorEmail: null }] },
        0,
      );
      await harness.store.applyPending(
        { document: stored, changes: [], authorId: 'user-1', authorEmail: 'owner@example.com' },
        seeded.version,
      );
      await applyOne(harness, replaceWith({ greeting: 'Hi' }));

      const state = await harness.service.rollback(1, await versionOf(harness));

      expect(state.pending?.edits).toEqual([{ kind: 'replace', document: stored }]);
    });

    it('names the lock before the value problem for a locked key', async () => {
      vi.stubEnv('HYDRAOS_PLUGIN_HELLO_WORLD_SETTINGS', '{"level":1}');

      await expect(harness.service.edit(setting('level', 'text'), 0)).rejects.toThrow(
        'The environment variable HYDRAOS_PLUGIN_HELLO_WORLD_SETTINGS sets this value.',
      );
    });
  });

  describe('check and apply', () => {
    it('check passes the candidate layer and returns the errors of a layer that cannot boot', async () => {
      registry.check.mockReturnValue({ ok: false, errors: ['contract x has no provider'], warnings: ['w'] });
      await harness.service.edit(ENABLE, await versionOf(harness));

      const result = await harness.service.check();

      expect(result).toEqual({ ok: false, errors: ['contract x has no provider'], warnings: ['w'], version: 1 });
      expect(registry.check).toHaveBeenCalledExactlyOnceWith({
        layer: { plugins: [{ package: HELLO, enabled: false, settings: {} }], bind: {}, prefer: {}, grants: {} },
      });
      expect(await harness.store.latestRevision()).toBeNull();
    });

    it('check returns the version of the set that it checked, also after another operator changed it', async () => {
      const first = await harness.service.edit(ENABLE, await versionOf(harness));
      const second = await harness.service.edit(GRANT, first.pending.version);

      expect((await harness.service.check()).version).toBe(second.pending.version);
    });

    it('check returns the cleared version when no set is pending, and 0 before any set existed', async () => {
      expect((await harness.service.check()).version).toBe(0);
      await applyOne(harness);

      expect((await harness.service.check()).version).toBe(2);
    });

    it('apply refuses a layer that cannot boot and keeps the error text out of the message', async () => {
      registry.check.mockReturnValue({ ok: false, errors: ['token "hunter2" is too short'], warnings: [] });
      await harness.service.edit(ENABLE, await versionOf(harness));

      const refusal = await harness.service.apply(1).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(String(refusal)).toContain('The hub cannot boot with these changes. Run the check to see the problems.');
      expect(String(refusal)).not.toContain('hunter2');
      expect(await harness.store.latestRevision()).toBeNull();
      expect((await harness.store.pending())?.version).toBe(1);
    });

    it('apply needs both permissions when the set holds a grant edit', async () => {
      await harness.service.edit(ENABLE, await versionOf(harness));
      await harness.service.edit(GRANT, 1);
      harness.context.granted = new Set(['plugin-config:write']);

      await expect(harness.service.apply(2)).rejects.toThrow('missing permission');
      expect(await harness.store.latestRevision()).toBeNull();
    });

    it('apply answers 400 when no pending set exists or when it changes nothing', async () => {
      await expect(harness.service.apply(0)).rejects.toBeInstanceOf(BadRequestException);
      await harness.service.edit({ kind: 'enabled', package: HELLO, value: null }, await versionOf(harness));

      await expect(harness.service.apply(1)).rejects.toThrow('The pending changes do not change the plugin config.');
    });

    it('apply stores a revision, clears the pending set and logs one audit payload', async () => {
      await harness.service.edit(ENABLE, await versionOf(harness));
      harness.context.buildAuditPayload.mockClear();
      harness.logger.log.mockClear();

      const state = await harness.service.apply(1);

      expect(state).toMatchObject({ appliedRevision: 1, pending: null, restartRequired: true });
      expect(state.layer).toEqual({
        plugins: [{ package: HELLO, enabled: false, settings: {} }],
        bind: {},
        prefer: {},
        grants: {},
      });
      expect(await harness.store.latestRevision()).toMatchObject({
        number: 1,
        authorId: 'user-1',
        authorEmail: 'owner@example.com',
        changes: [
          { area: 'enabled', subject: HELLO, after: false },
        ],
      });
      expect(harness.context.buildAuditPayload).toHaveBeenCalledOnce();
      expect(harness.logger.log).toHaveBeenCalledExactlyOnceWith(
        'Plugin config revision 1 applied with 1 change(s) | authors=owner@example.com | actor=owner@example.com (user-1)',
      );
    });

    it('apply lists each distinct author of the pending edits in the log line', async () => {
      await harness.service.edit(ENABLE, await versionOf(harness));
      harness.context.email = 'second@example.com';
      await harness.service.edit(GRANT, 1);
      harness.context.email = 'owner@example.com';
      await harness.service.edit({ ...ENABLE, value: true }, 2);
      harness.logger.log.mockClear();

      await harness.service.apply(3);

      expect(harness.logger.log).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('authors=owner@example.com,second@example.com |'),
      );
    });

    it('builds the next candidate on the applied revision', async () => {
      await applyOne(harness);

      const state = await harness.service.edit(GRANT, await versionOf(harness));

      expect(state.pending).toMatchObject({
        baseRevision: 1,
        changes: [{ area: 'grant', subject: 'hello-world', key: 'db:full', after: true }],
      });
    });
  });

  describe('snapshot step', () => {
    it('refuses apply and rollback with 400 when this hub did not read the snapshot, and stores nothing', async () => {
      await applyOne(harness);
      const edited = await harness.service.edit(GRANT, await versionOf(harness));
      registry.snapshotRead = false;

      await expect(harness.service.apply(edited.pending.version)).rejects.toThrow('did not read the plugin config snapshot');
      await expect(harness.service.rollback(1, edited.pending.version)).rejects.toThrow(
        'did not read the plugin config snapshot',
      );
      await expect(harness.service.apply(edited.pending.version)).rejects.toBeInstanceOf(BadRequestException);
      expect(await harness.store.latestRevision()).toMatchObject({ number: 1 });
      expect((await harness.store.pending())?.version).toBe(edited.pending.version);
    });

    it('still takes an edit and a check when this hub did not read the snapshot', async () => {
      registry.snapshotRead = false;

      const edited = await harness.service.edit(ENABLE, 0);

      expect(edited.pending?.edits).toEqual([ENABLE]);
      await expect(harness.service.check()).resolves.toMatchObject({ ok: true });
    });

    it('applies when the recovery switch is off, which removes the snapshot', async () => {
      registry.snapshotRead = false;
      vi.stubEnv('HYDRAOS_PLUGIN_DB_LAYER', 'off');

      await expect(applyOne(harness)).resolves.toMatchObject({ appliedRevision: 1 });
    });
  });

  describe('revisions and rollback', () => {
    it('lists the revisions newest first', async () => {
      await applyOne(harness);
      await applyOne(harness, GRANT);

      const revisions = await harness.service.listRevisions();

      expect(revisions.map((revision) => revision.number)).toEqual([2, 1]);
      expect(revisions[0]).toMatchObject({
        authorEmail: 'owner@example.com',
        changes: [{ area: 'grant', subject: 'hello-world', key: 'db:full', after: true }],
      });
      expect(Number.isNaN(Date.parse(revisions[0].appliedAt))).toBe(false);
    });

    it('rollback creates a pending set that equals the old revision and lists the grant change', async () => {
      await applyOne(harness);
      await applyOne(harness, GRANT);

      const state = await harness.service.rollback(1, await versionOf(harness));

      expect(state.appliedRevision).toBe(2);
      expect(state.pending).toMatchObject({
        version: 5,
        baseRevision: 2,
        edits: [{ kind: 'replace', document: (await harness.store.revision(1))?.document }],
        changes: [{ area: 'grant', subject: 'hello-world', key: 'db:full', before: true }],
      });
      expect(harness.logger.log).toHaveBeenLastCalledWith(
        'Plugin config rollback to revision 1 prepared | actor=owner@example.com (user-1)',
      );

      const applied = await harness.service.apply(state.pending.version);

      expect(applied.appliedRevision).toBe(3);
      expect(applied.layer).toEqual((await harness.store.revision(1))?.document);
    });

    it('rollback to the applied revision answers 400 and stores nothing', async () => {
      await applyOne(harness);
      await applyOne(harness, GRANT);

      const refusal = await harness.service.rollback(2, await versionOf(harness)).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(String(refusal)).toContain('The config layer already equals revision 2.');
      expect(await harness.store.pending()).toBeNull();
      expect(harness.logger.log).not.toHaveBeenCalledWith(expect.stringContaining('rollback'));
    });

    it('rollback to an older revision with the same document as the applied layer answers 400', async () => {
      await applyOne(harness);
      await applyOne(harness, GRANT);
      await applyOne(harness, { ...GRANT, granted: false });

      await expect(harness.service.rollback(1, await versionOf(harness))).rejects.toThrow('The config layer already equals revision 1.');
      expect(await harness.store.pending()).toBeNull();
    });

    it('rollback to the revision that the pending set already gives answers 400 and keeps the set', async () => {
      await applyOne(harness);
      await applyOne(harness, GRANT);
      const prepared = await harness.service.rollback(1, await versionOf(harness));

      await expect(harness.service.rollback(1, prepared.pending.version)).rejects.toThrow(
        'The pending changes already give revision 1.',
      );
      expect((await harness.store.pending())?.version).toBe(prepared.pending.version);
    });

    it('rollback to the applied revision removes a pending set that differs from it', async () => {
      await applyOne(harness);
      const edited = await harness.service.edit(GRANT, await versionOf(harness));

      const state = await harness.service.rollback(1, edited.pending.version);

      expect(state.pending).toBeNull();
      expect(state.appliedRevision).toBe(1);
      expect(await harness.store.pending()).toBeNull();
      expect(harness.logger.log).toHaveBeenLastCalledWith(
        'Plugin config rollback to revision 1 discarded the pending changes | actor=owner@example.com (user-1)',
      );
    });

    it('rollback to the applied revision with a stale version answers 409 and keeps the pending set', async () => {
      await applyOne(harness);
      const edited = await harness.service.edit(GRANT, await versionOf(harness));

      await expect(harness.service.rollback(1, edited.pending.version - 1)).rejects.toBeInstanceOf(ConflictException);
      expect(await harness.store.pending()).toMatchObject({
        version: edited.pending.version,
        edits: [{ edit: GRANT }],
      });
    });

    it('rollback to an older revision replaces a pending set that differs from it', async () => {
      await applyOne(harness);
      await applyOne(harness, GRANT);
      const edited = await harness.service.edit({ ...ENABLE, value: true }, await versionOf(harness));

      const state = await harness.service.rollback(1, edited.pending.version);

      expect(state.pending).toMatchObject({
        baseRevision: 2,
        edits: [{ kind: 'replace', document: (await harness.store.revision(1))?.document }],
        changes: [{ area: 'grant', subject: 'hello-world', key: 'db:full', before: true }],
      });
    });

    it('rollback keeps the lock refusal before the equal-document refusal', async () => {
      await applyOne(harness);
      await applyOne(harness, GRANT);
      await harness.service.rollback(1, await versionOf(harness));
      vi.stubEnv('HYDRAOS_PLUGIN_HELLO_WORLD_GRANTS', 'db:full');

      await expect(harness.service.rollback(1, await versionOf(harness))).rejects.toThrow('HYDRAOS_PLUGIN_HELLO_WORLD_GRANTS');
    });

    it('rollback answers 404 for a revision that does not exist', async () => {
      await expect(harness.service.rollback(9, await versionOf(harness))).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('url settings', () => {
    const SECRET = 'hunter2';
    const WITH_USER = `https://ops:${SECRET}@api.example.test/v1`;
    const WITH_TOKEN = `https://api.example.test/v1?region=eu&access_token=${SECRET}`;
    const CLEAN = 'https://api.example.test/v1?region=eu';

    async function seedRevision(harness: Harness, settings: Record<string, unknown>, changes: unknown[] = []) {
      const edit = replaceWith(settings);
      const version = await versionOf(harness);
      await harness.store.savePending({ baseRevision: null, edits: [{ edit, authorEmail: 'owner@example.com' }] }, version);
      if (edit.kind !== 'replace') throw new Error('replace edit expected');
      return harness.store.applyPending(
        {
          document: pluginLayerDocumentSchema.parse(edit.document),
          changes: z.array(PluginLayerChangeSchema).parse(changes),
          authorId: 'user-1',
          authorEmail: 'owner@example.com',
        },
        version + 1,
      );
    }

    it.each([
      ['a user and a password', WITH_USER],
      ['a token in the query', WITH_TOKEN],
    ])('refuses a setting edit with %s and stores nothing', async (_name, value) => {
      const refusal = await harness.service.edit(setting('endpoint', value), 0).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(String(refusal)).toContain('Put the secret in the environment variable of a secret setting');
      expect(String(refusal)).not.toContain(SECRET);
      expect(await harness.store.pending()).toBeNull();
    });

    it.each([
      ['an undeclared key of an installed plugin', setting('legacyUrl', WITH_USER)],
      ['a plugin without a config schema', setting('anything', WITH_USER, NO_SCHEMA)],
      ['a package that is not installed', setting('anything', WITH_USER, '@hydrahost/plugin-missing')],
    ])('refuses a credential for %s and stores nothing', async (_name, edit) => {
      const refusal = await harness.service.edit(edit, 0).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(String(refusal)).toContain('Put the secret in the environment variable of a secret setting');
      expect(String(refusal)).not.toContain(SECRET);
      expect(await harness.store.pending()).toBeNull();
    });

    it('refuses a setting edit with a credential for a setting that is not a URL type', async () => {
      await expect(harness.service.edit(setting('greeting', WITH_USER), 0)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses a replace edit that sets a credential', async () => {
      const refusal = await harness.service
        .edit(replaceWith({ endpoint: WITH_USER }), 0)
        .catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(String(refusal)).not.toContain(SECRET);
      expect(await harness.store.pending()).toBeNull();
    });

    it('names the position of an edit with a credential in a list', async () => {
      await expect(
        harness.service.editBatch([setting('greeting', 'Hi'), setting('endpoint', WITH_USER)], 0),
      ).rejects.toThrow('Edit 2 (setting endpoint of @hydrahost/plugin-hello-world) is refused');
    });

    it('refuses a rollback to a revision that holds a credential', async () => {
      await seedRevision(harness, { endpoint: WITH_USER });
      await applyOne(harness, setting('endpoint', CLEAN));

      const refusal = await harness.service.rollback(1, await versionOf(harness)).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(String(refusal)).not.toContain(SECRET);
    });

    it('masks the credentials of the layer, the pending edits and their changes in the state', async () => {
      await seedRevision(harness, { endpoint: WITH_USER });
      await harness.store.savePending(
        {
          baseRevision: 1,
          edits: [
            { edit: setting('endpoint', WITH_TOKEN), authorEmail: 'owner@example.com' },
            { edit: replaceWith({ endpoint: WITH_USER, greeting: 'Hi' }), authorEmail: 'owner@example.com' },
          ],
        },
        await versionOf(harness),
      );

      const state = await harness.service.getState();

      expect(JSON.stringify(state)).not.toContain(SECRET);
      expect(state.layer.plugins[0].settings).toEqual({ endpoint: 'https://api.example.test/v1' });
      expect(state.pending?.edits).toMatchObject([
        { kind: 'setting', key: 'endpoint', value: 'https://api.example.test/v1?region=eu' },
        { kind: 'replace', document: { plugins: [{ settings: { endpoint: 'https://api.example.test/v1' } }] } },
      ]);
      expect(state.pending?.changes).toEqual([
        { area: 'setting', subject: HELLO, key: 'greeting', after: 'Hi' },
      ]);
      expect((await harness.store.pending())?.edits[0].edit).toEqual(setting('endpoint', WITH_TOKEN));
      expect((await harness.store.latestRevision())?.document.plugins[0].settings).toEqual({ endpoint: WITH_USER });
    });

    it('masks the values before and after of a change that the pending set shows', async () => {
      await seedRevision(harness, { endpoint: WITH_USER });
      await harness.store.savePending(
        { baseRevision: 1, edits: [{ edit: setting('endpoint', WITH_TOKEN), authorEmail: null }] },
        await versionOf(harness),
      );

      const state = await harness.service.getState();

      expect(state.pending?.changes).toEqual([
        {
          area: 'setting',
          subject: HELLO,
          key: 'endpoint',
          before: 'https://api.example.test/v1',
          after: 'https://api.example.test/v1?region=eu',
        },
      ]);
    });

    it('masks the values before and after in the changes of each revision', async () => {
      await seedRevision(harness, { endpoint: WITH_TOKEN }, [
        { area: 'setting', subject: HELLO, key: 'endpoint', before: WITH_USER, after: WITH_TOKEN },
        { area: 'grant', subject: 'hello-world', key: 'db:full', after: true },
      ]);

      const [revision] = await harness.service.listRevisions();

      expect(JSON.stringify(revision)).not.toContain(SECRET);
      expect(revision.changes).toEqual([
        {
          area: 'setting',
          subject: HELLO,
          key: 'endpoint',
          before: 'https://api.example.test/v1',
          after: 'https://api.example.test/v1?region=eu',
        },
        { area: 'grant', subject: 'hello-world', key: 'db:full', after: true },
      ]);
      expect((await harness.store.revision(1))?.changes[0]).toMatchObject({ before: WITH_USER, after: WITH_TOKEN });
    });
  });

  describe('state', () => {
    it('answers a state with management off and reads no store', async () => {
      registry.management = 'off';
      const latest = vi.spyOn(harness.store, 'latestRevision');

      const state = await harness.service.getState();

      expect(state).toMatchObject({ management: 'off', pending: null, canWriteConfig: false, canWriteGrants: false });
      expect(await harness.service.listRevisions()).toEqual([]);
      expect(latest).not.toHaveBeenCalled();
    });

    it('refuses a reader outside the operator audience', async () => {
      harness.context.isOperatorAudience = false;

      await expect(harness.service.getState()).rejects.toBeInstanceOf(ForbiddenException);
      await expect(harness.service.listRevisions()).rejects.toBeInstanceOf(ForbiddenException);
    });

    it.each([
      ['staff', { isStaff: true }, false, false],
      ['an api key', { identity: { authType: AuthType.ApiKey } }, false, false],
      ['a session without the permissions', { granted: new Set<string>() }, false, false],
      ['a session with plugin-config:write only', { granted: new Set(['plugin-config:write']) }, true, false],
      ['the owner session', {}, true, true],
    ])('answers the state to %s with the write flags that it holds', async (_name, overrides, config, grants) => {
      Object.assign(harness.context, overrides);

      const state = await harness.service.getState();

      expect(state).toMatchObject({ management: 'full', canWriteConfig: config, canWriteGrants: grants });
    });

    it('reports restartRequired when the applied revision differs from the booted revision', async () => {
      expect((await harness.service.getState()).restartRequired).toBe(false);
      await applyOne(harness);

      expect(await harness.service.getState()).toMatchObject({ bootedRevision: null, restartRequired: true });
      registry.revision = 1;
      expect(await harness.service.getState()).toMatchObject({ bootedRevision: 1, restartRequired: false });
    });

    it('keeps restartRequired true while any live process runs another revision than the applied one', async () => {
      await applyOne(harness);
      registry.revision = 1;
      const record = { pid: 1, recovery: null, startedAt: new Date('2026-12-10T08:00:00Z') };
      await harness.store.upsertBootRecord({ ...record, id: 'restarted', hostname: 'hub-a', revision: 1 });
      await harness.store.upsertBootRecord({ ...record, id: 'lagging', hostname: 'hub-b', revision: null });

      expect(await harness.service.getState()).toMatchObject({ bootedRevision: 1, restartRequired: true });

      await harness.store.upsertBootRecord({ ...record, id: 'lagging', hostname: 'hub-b', revision: 1 });

      expect(await harness.service.getState()).toMatchObject({ bootedRevision: 1, restartRequired: false });
    });

    it('reports the version that the next write sends: 0 with no row, then the cleared and the held version', async () => {
      expect((await harness.service.getState()).pendingVersion).toBe(0);

      const edited = await harness.service.edit(ENABLE, 0);

      expect(edited.pendingVersion).toBe(1);
      expect(edited.pending?.version).toBe(1);
      await harness.service.apply(1);
      expect(await harness.service.getState()).toMatchObject({ pending: null, pendingVersion: 2 });
    });

    it('reports the recovery switch and asks for no restart while it is set', async () => {
      await applyOne(harness);
      vi.stubEnv('HYDRAOS_PLUGIN_DB_LAYER', 'off');
      expect(await harness.service.getState()).toMatchObject({ recovery: 'off', restartRequired: false });

      vi.stubEnv('HYDRAOS_PLUGIN_DB_LAYER', '1');
      expect(await harness.service.getState()).toMatchObject({ recovery: 1, restartRequired: false });
    });

    it('reports whether this hub read the snapshot or its marker at start, and not whether the variable is set', async () => {
      vi.stubEnv('HYDRAOS_PLUGIN_LAYER_SNAPSHOT', '/tmp/hydraos-plugin-layer.json');
      registry.snapshotRead = false;
      expect((await harness.service.getState()).snapshotStepSeen).toBe(false);

      registry.snapshotRead = true;
      expect((await harness.service.getState()).snapshotStepSeen).toBe(true);
    });

    it('counts a hub with the recovery switch off as having seen the step, since that mode removes the snapshot', async () => {
      registry.snapshotRead = false;
      vi.stubEnv('HYDRAOS_PLUGIN_DB_LAYER', 'off');

      expect((await harness.service.getState()).snapshotStepSeen).toBe(true);
    });

    it('lists the hub processes that refreshed their record in the last three minutes, and no dead one', async () => {
      vi.useFakeTimers({ now: new Date('2026-12-10T11:56:59Z') });
      const record = { pid: 1, recovery: null, startedAt: new Date('2026-12-10T08:00:00Z') };
      await harness.store.upsertBootRecord({ ...record, id: 'dead', hostname: 'hub-a', revision: 1 });
      vi.setSystemTime(new Date('2026-12-10T11:58:00Z'));
      await harness.store.upsertBootRecord({ ...record, id: 'restarted', hostname: 'hub-a', revision: 2 });
      vi.setSystemTime(new Date('2026-12-10T11:59:00Z'));
      await harness.store.upsertBootRecord({ ...record, id: 'replica', hostname: 'hub-b', revision: 2 });
      vi.setSystemTime(new Date('2026-12-10T12:00:00Z'));

      const state = await harness.service.getState();

      expect(state.processes).toEqual([
        { hostname: 'hub-a', revision: 2, lastSeenAt: '2026-12-10T11:58:00.000Z' },
        { hostname: 'hub-b', revision: 2, lastSeenAt: '2026-12-10T11:59:00.000Z' },
      ]);
    });
  });

  it('the api-client layer schema and the plugins-config layer schema accept the same fixture', () => {
    const fixture = {
      plugins: [{ package: HELLO, enabled: true, settings: { greeting: 'Hello', nested: { a: [1, 2] } } }],
      bind: { [GEOCODER]: 'google-maps', 'hydraos/fabric/v1': { INFINIBAND: 'ufm' } },
      prefer: { [GEOCODER]: ['google-maps', 'osm'] },
      grants: { ufm: ['gate:device.provision', 'db:full'] },
    };

    expect(PluginLayerDocumentSchema.parse(fixture)).toEqual(fixture);
    expect(pluginLayerDocumentSchema.parse(fixture)).toEqual(fixture);
    expect(PluginLayerDocumentSchema.safeParse({ ...fixture, extends: [] }).success).toBe(false);
    expect(pluginLayerDocumentSchema.safeParse({ ...fixture, extends: [] }).success).toBe(false);
  });
});
