// buildSettingsDocument returns the source of each top-level setting and the value of the plain ones only.
import { envDefault, envParsed, type PluginManifest, secretSetting } from '@hydrahost/plugin-sdk';
import { PluginSettingsDocumentSchema } from '@repo/api-client';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ZodTypeAny } from 'zod';

import type { DiscoveredPackage } from './discover.js';
import type { HydraosConfigEntry } from './hydraos-config.js';
import { buildSettingsDocument } from './settings-document.js';

const { z }: typeof import('zod') = createRequire(import.meta.url)('zod');

const OPERATOR_FILE = '/etc/hydraos/hydraos.config.json';
const SECRET = 's3cret';

function fixturePackage(manifest: Partial<PluginManifest<ZodTypeAny | undefined>> | undefined): DiscoveredPackage {
  return {
    name: '@acme/plugin-fix',
    meta: { id: 'fix', backend: '.', enable: true },
    version: '1.0.0',
    installedIn: 'plugins-config',
    usesRecords: false,
    manifest: manifest === undefined ? undefined : { id: 'fix', version: '1.0.0', ...manifest },
  };
}

function entryOf(settings: Record<string, unknown>): HydraosConfigEntry {
  return {
    package: '@acme/plugin-fix',
    settings,
    sources: {
      package: OPERATOR_FILE,
      settings: Object.fromEntries(Object.keys(settings).map((key) => [key, OPERATOR_FILE])),
    },
  };
}

const configSchema = z.object({
  apiKey: secretSetting(z.string().default(envDefault('FIX_KEY'))),
  region: z.string().default('us').describe('Region of the service.'),
  nested: z.object({ token: secretSetting(z.string()) }).optional(),
  retries: z.number().default(3),
  verbose: z.boolean().default(false),
  mode: z.enum(['plan', 'apply']).default('plan'),
  tags: z.array(z.string()).default([]),
  note: z.string().default(''),
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('buildSettingsDocument', () => {
  it('returns the source of every field and the value of the plain fields only', () => {
    vi.stubEnv('FIX_KEY', SECRET);
    const env = { FIX_KEY: SECRET };
    const entry = entryOf({ region: 'eu', nested: { token: 'nested-s3cret' }, tags: ['a'], stale: true });

    const document = buildSettingsDocument(fixturePackage({ configSchema }), entry, env, true);

    expect(PluginSettingsDocumentSchema.parse(document)).toEqual(document);
    expect(document).toEqual({
      pluginId: 'fix',
      enabled: true,
      hasSchema: true,
      fields: [
        {
          key: 'apiKey',
          kind: 'string',
          secret: true,
          needsGrantsWrite: false,
          required: false,
          envNames: ['FIX_KEY'],
          set: true,
          source: 'env:FIX_KEY',
        },
        {
          key: 'region',
          kind: 'string',
          description: 'Region of the service.',
          secret: false,
          needsGrantsWrite: true,
          required: false,
          default: 'us',
          set: true,
          source: OPERATOR_FILE,
          value: 'eu',
        },
        {
          key: 'nested',
          kind: 'json',
          secret: true,
          needsGrantsWrite: false,
          required: false,
          set: true,
          source: OPERATOR_FILE,
        },
        {
          key: 'retries',
          kind: 'number',
          secret: false,
          needsGrantsWrite: true,
          required: false,
          default: 3,
          set: true,
          value: 3,
        },
        {
          key: 'verbose',
          kind: 'boolean',
          secret: false,
          needsGrantsWrite: true,
          required: false,
          default: false,
          set: true,
          value: false,
        },
        {
          key: 'mode',
          kind: 'enum',
          options: ['plan', 'apply'],
          secret: false,
          needsGrantsWrite: true,
          required: false,
          default: 'plan',
          set: true,
          value: 'plan',
        },
        {
          key: 'tags',
          kind: 'json',
          secret: false,
          needsGrantsWrite: true,
          required: false,
          default: [],
          set: true,
          source: OPERATOR_FILE,
          value: ['a'],
        },
        { key: 'note', kind: 'string', secret: false, needsGrantsWrite: true, required: false, set: false },
      ],
      ignoredSettings: ['stale'],
    });
    for (const field of document.fields.filter((candidate) => candidate.secret)) {
      expect(field).not.toHaveProperty('value');
    }
  });

  it('never holds a secret value, from the environment or from a layer', () => {
    vi.stubEnv('FIX_KEY', SECRET);
    const entry = entryOf({ nested: { token: 'nested-s3cret' } });

    const text = JSON.stringify(
      buildSettingsDocument(fixturePackage({ configSchema }), entry, { FIX_KEY: SECRET }, true),
    );

    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('nested-s3cret');
  });

  it('never holds a secret value that a layer sets in place of the environment', () => {
    const entry = entryOf({ apiKey: 'layer-s3cret' });

    const document = buildSettingsDocument(fixturePackage({ configSchema }), entry, {}, false);

    expect(document.enabled).toBe(false);
    expect(document.fields[0]).toEqual({
      key: 'apiKey',
      kind: 'string',
      secret: true,
      needsGrantsWrite: false,
      required: false,
      envNames: ['FIX_KEY'],
      set: true,
      source: OPERATOR_FILE,
    });
    expect(JSON.stringify(document)).not.toContain('layer-s3cret');
  });

  it('reports a secret with no value as not set', () => {
    const document = buildSettingsDocument(fixturePackage({ configSchema }), undefined, {}, true);

    expect(document.fields[0]).toEqual({
      key: 'apiKey',
      kind: 'string',
      secret: true,
      needsGrantsWrite: false,
      required: false,
      envNames: ['FIX_KEY'],
      set: false,
    });
    expect(document.ignoredSettings).toEqual([]);
  });

  it('gives no field a value when the settings do not parse', () => {
    const entry = entryOf({ region: 'eu', retries: 'many' });

    const document = buildSettingsDocument(fixturePackage({ configSchema }), entry, {}, true);

    expect(document.fields.filter((field) => 'value' in field)).toEqual([]);
    expect(document.fields[1]).toMatchObject({ key: 'region', source: OPERATOR_FILE });
  });

  it('reports the configured fields as set when the settings do not parse', () => {
    const entry = entryOf({ region: 'eu', retries: 'many', note: '' });

    const document = buildSettingsDocument(fixturePackage({ configSchema }), entry, { FIX_KEY: SECRET }, true);

    expect(document.fields.filter((field) => field.set).map((field) => field.key)).toEqual([
      'apiKey',
      'region',
      'retries',
    ]);
    expect(JSON.stringify(document)).not.toContain(SECRET);
  });

  it('gives no field a value when a schema default throws', () => {
    const throwing = z.object({
      region: z.string().default('us'),
      port: z.number().default(() => {
        throw new Error('PORT is not a number');
      }),
    });

    const document = buildSettingsDocument(fixturePackage({ configSchema: throwing }), undefined, {}, true);

    expect(document.fields).toEqual([
      {
        key: 'region',
        kind: 'string',
        secret: false,
        needsGrantsWrite: false,
        required: false,
        default: 'us',
        set: false,
      },
      { key: 'port', kind: 'number', secret: false, needsGrantsWrite: false, required: true, set: false },
    ]);
  });

  it('reads the fields of a refined settings schema', () => {
    const refined = z.object({ region: z.string().default('us') }).refine(() => true);

    const document = buildSettingsDocument(fixturePackage({ configSchema: refined }), undefined, {}, true);

    expect(document.fields).toEqual([
      {
        key: 'region',
        kind: 'string',
        secret: false,
        needsGrantsWrite: false,
        required: false,
        default: 'us',
        set: true,
        value: 'us',
      },
    ]);
  });

  it('shows a transformed field as json', () => {
    const transformed = z.object({ hosts: z.string().transform((value) => value.split(',')) });

    const document = buildSettingsDocument(
      fixturePackage({ configSchema: transformed }),
      entryOf({ hosts: 'a,b' }),
      {},
      true,
    );

    expect(document.fields).toEqual([
      {
        key: 'hosts',
        kind: 'json',
        secret: false,
        needsGrantsWrite: false,
        required: true,
        set: true,
        source: OPERATOR_FILE,
        value: ['a', 'b'],
      },
    ]);
  });

  it.each([
    [
      'an http URL with a user and a password',
      'https://ops:hunter2@thanos.example.test/api/v1',
      'https://thanos.example.test/api/v1',
    ],
    [
      'a redis URL with only a password',
      'redis://:hunter2@redis.example.test:6379/0',
      'redis://redis.example.test:6379/0',
    ],
    [
      'a postgres URL with a user and a password',
      'postgres://app:hunter2@db.example.test/hub',
      'postgres://db.example.test/hub',
    ],
    ['an amqp URL with only a user', 'amqp://hunter2@mq.example.test', 'amqp://mq.example.test'],
    [
      'an http URL with a token in the query',
      'https://thanos.example.test/api?step=30&access_token=hunter2',
      'https://thanos.example.test/api?step=30',
    ],
    [
      'an http URL with a user and an api key in the query',
      'https://ops:hunter2@thanos.example.test/api?apiKey=hunter2',
      'https://thanos.example.test/api',
    ],
  ])('removes the credentials of %s', (_name, url, shown) => {
    const schema = z.object({ url: z.string() });

    const document = buildSettingsDocument(fixturePackage({ configSchema: schema }), entryOf({ url }), {}, true);

    expect(document.fields).toEqual([
      {
        key: 'url',
        kind: 'string',
        secret: false,
        needsGrantsWrite: false,
        required: true,
        set: true,
        source: OPERATOR_FILE,
        value: shown,
        credentialsRemoved: true,
      },
    ]);
    expect(PluginSettingsDocumentSchema.parse(document)).toEqual(document);
    expect(JSON.stringify(document)).not.toContain('hunter2');
  });

  it('removes the credentials of a URL inside an object or an array value', () => {
    const schema = z.object({
      upstream: z.object({ name: z.string(), urls: z.array(z.string()) }),
      mirrors: z.array(z.string()),
    });
    const entry = entryOf({
      upstream: { name: 'main', urls: ['https://a.example.test', 'https://ops:hunter2@b.example.test/'] },
      mirrors: ['https://c.example.test/'],
    });

    const document = buildSettingsDocument(fixturePackage({ configSchema: schema }), entry, {}, true);

    expect(document.fields).toEqual([
      {
        key: 'upstream',
        kind: 'json',
        secret: false,
        needsGrantsWrite: false,
        required: true,
        set: true,
        source: OPERATOR_FILE,
        value: { name: 'main', urls: ['https://a.example.test', 'https://b.example.test/'] },
        credentialsRemoved: true,
      },
      {
        key: 'mirrors',
        kind: 'json',
        secret: false,
        needsGrantsWrite: false,
        required: true,
        set: true,
        source: OPERATOR_FILE,
        value: ['https://c.example.test/'],
      },
    ]);
    expect(JSON.stringify(document)).not.toContain('hunter2');
  });

  it.each([
    ['a URL with no credentials', 'https://thanos.example.test/api/v1?step=30'],
    ['an email address', 'ops@example.test'],
    ['a text with an at sign', 'page ops@example.test: disk full'],
    ['a host and a port', 'db.example.test:5432'],
  ])('leaves %s unchanged', (_name, text) => {
    const schema = z.object({ text: z.string() });

    const document = buildSettingsDocument(fixturePackage({ configSchema: schema }), entryOf({ text }), {}, true);

    expect(document.fields).toEqual([
      {
        key: 'text',
        kind: 'string',
        secret: false,
        needsGrantsWrite: false,
        required: true,
        set: true,
        source: OPERATOR_FILE,
        value: text,
      },
    ]);
  });

  describe('needsGrantsWrite', () => {
    const withSecret = z.object({
      baseUrl: z.string().url().default('https://api.example.test'),
      urls: z.array(z.string().url()).optional(),
      name: z.string().optional(),
      port: z.number().optional(),
      debug: z.boolean().optional(),
      apiKey: secretSetting(z.string()).optional(),
    });
    const withoutSecret = z.object({
      baseUrl: z.string().url(),
      name: z.string().optional(),
      port: z.number().optional(),
      debug: z.boolean().optional(),
    });

    function flagsOf(configSchema: ZodTypeAny): Record<string, boolean> {
      const document = buildSettingsDocument(fixturePackage({ configSchema }), undefined, {}, true);
      return Object.fromEntries(document.fields.map((field) => [field.key, field.needsGrantsWrite]));
    }

    it('is true for each setting that is not a secret, of a plugin that has a secret setting', () => {
      expect(flagsOf(withSecret)).toEqual({
        baseUrl: true,
        urls: true,
        name: true,
        port: true,
        debug: true,
        apiKey: false,
      });
    });

    it('is false for every setting of a plugin that has no secret setting', () => {
      expect(flagsOf(withoutSecret)).toEqual({ baseUrl: false, name: false, port: false, debug: false });
    });
  });

  describe('the facts of a field that a form reads', () => {
    enum Level {
      Low = 'low',
      High = 'high',
    }
    enum Tier {
      Bronze,
      Gold = 'gold',
    }
    const facts = z.object({
      name: z.string(),
      port: z.number(),
      debug: z.boolean(),
      mode: z.enum(['plan', 'apply']),
      level: z.nativeEnum(Level).optional(),
      tier: z.nativeEnum(Tier).default(Tier.Gold),
      hosts: z.array(z.string()),
      label: z.string().optional(),
      region: z.string().default('us'),
      endpoint: z.string().default(envDefault(['FIX_ENDPOINT', 'FIX_URL'], 'https://api.example.test')),
      zone: z.string().default(envDefault('FIX_ZONE')),
      token: secretSetting(z.string().default(envDefault('FIX_TOKEN', 'fallback-s3cret'))),
      password: secretSetting(z.string()),
      database: z.string().default('postgres://app:hunter2@db.example.test/hub'),
    });
    const complete = {
      name: 'hub',
      port: 1,
      debug: true,
      mode: 'plan',
      hosts: [],
      password: 'layer-s3cret',
    };

    function fieldOf(key: string, entry?: HydraosConfigEntry, configSchema: ZodTypeAny = facts) {
      const document = buildSettingsDocument(fixturePackage({ configSchema }), entry, {}, true);
      return document.fields.find((field) => field.key === key);
    }

    it.each(['name', 'port', 'debug', 'mode', 'hosts', 'password'])(
      'marks %s, which has no default, as required',
      (key) => {
        expect(fieldOf(key)).toMatchObject({ required: true });
        expect(fieldOf(key)).not.toHaveProperty('default');
      },
    );

    it.each(['level', 'label', 'region', 'endpoint', 'zone', 'token', 'tier', 'database'])(
      'marks %s, which is optional or has a default, as not required',
      (key) => {
        expect(fieldOf(key)).toMatchObject({ required: false });
      },
    );

    it('keeps a required setting required when a layer sets it', () => {
      expect(fieldOf('name', entryOf({ name: 'a' }))).toMatchObject({ required: true, set: true });
    });

    it('lists the options of an enum setting', () => {
      expect(fieldOf('mode')).toMatchObject({ kind: 'enum', options: ['plan', 'apply'] });
    });

    it('lists the string values of an optional native enum setting', () => {
      expect(fieldOf('level')).toMatchObject({ kind: 'enum', options: ['low', 'high'] });
    });

    it('shows a native enum with a numeric member as json with no options', () => {
      expect(fieldOf('tier')).toMatchObject({ kind: 'json', default: 'gold' });
      expect(fieldOf('tier')).not.toHaveProperty('options');
    });

    it('shows a native enum with only numeric members as json with no options', () => {
      enum Rank {
        First,
        Second,
      }
      const numeric = z.object({ rank: z.nativeEnum(Rank) });

      expect(fieldOf('rank', undefined, numeric)).toMatchObject({ kind: 'json' });
      expect(fieldOf('rank', undefined, numeric)).not.toHaveProperty('options');
    });

    it('shows an enum with no option as json with no options, as a native enum with no string member', () => {
      const options: [string, ...string[]] = ['only'];
      options.pop();
      const empty = z.object({ mode: z.enum(options) });

      expect(fieldOf('mode', undefined, empty)).toMatchObject({ kind: 'json' });
      expect(fieldOf('mode', undefined, empty)).not.toHaveProperty('options');
    });

    it.each([
      ['a branded string', z.string().brand('Region'), 'string'],
      ['a readonly number', z.number().readonly(), 'number'],
      ['a boolean with a catch', z.boolean().catch(false), 'boolean'],
      ['a branded enum with a default', z.enum(['plan', 'apply']).brand('Mode').default('plan'), 'enum'],
    ])('reads the kind of %s', (_name, wrapped, kind) => {
      expect(fieldOf('wrapped', undefined, z.object({ wrapped }))).toMatchObject({ kind });
    });

    it('lists the options of a readonly enum setting', () => {
      const wrapped = z.object({ mode: z.enum(['plan', 'apply']).readonly() });

      expect(fieldOf('mode', undefined, wrapped)).toMatchObject({ kind: 'enum', options: ['plan', 'apply'] });
    });

    it.each(['name', 'port', 'debug', 'hosts', 'label', 'region'])(
      'gives %s, which is not an enum, no options',
      (key) => {
        expect(fieldOf(key)).not.toHaveProperty('options');
      },
    );

    it('gives an optional setting no default', () => {
      expect(fieldOf('label')).not.toHaveProperty('default');
    });

    it('returns the schema default of a setting', () => {
      expect(fieldOf('region')).toMatchObject({ default: 'us' });
    });

    it('keeps the default of a setting that a layer sets to another value', () => {
      expect(fieldOf('region', entryOf({ ...complete, region: 'eu' }))).toMatchObject({ default: 'us', value: 'eu' });
    });

    it('returns the fallback of an env default when no variable is set', () => {
      expect(fieldOf('endpoint')).toMatchObject({
        default: 'https://api.example.test',
        envNames: ['FIX_ENDPOINT', 'FIX_URL'],
      });
    });

    it('gives an env default no default while one of its variables is set, and never the value of the variable', () => {
      vi.stubEnv('FIX_URL', 'plain-but-private');

      const field = fieldOf('endpoint');

      expect(field).not.toHaveProperty('default');
      expect(field).toMatchObject({ required: false, envNames: ['FIX_ENDPOINT', 'FIX_URL'] });
      expect(JSON.stringify(field)).not.toContain('plain-but-private');
    });

    it('gives an env default no default while the given environment sets one of its variables', () => {
      const document = buildSettingsDocument(
        fixturePackage({ configSchema: facts }),
        undefined,
        { FIX_ENDPOINT: 'plain-but-private' },
        true,
      );

      expect(document.fields.find((field) => field.key === 'endpoint')).not.toHaveProperty('default');
    });

    it('returns the fallback of an env default whose variable is empty', () => {
      vi.stubEnv('FIX_ENDPOINT', '');

      expect(fieldOf('endpoint')).toMatchObject({ default: 'https://api.example.test' });
    });

    const wrappedDefaults: [string, ZodTypeAny][] = [
      ['a readonly', z.string().default(envDefault('FIX_WRAPPED', 'fb')).readonly()],
      ['a brand', z.string().default(envDefault('FIX_WRAPPED', 'fb')).brand('Wrapped')],
      ['a catch', z.string().default(envDefault('FIX_WRAPPED', 'fb')).catch('caught')],
      ['a nullable readonly', z.string().default(envDefault('FIX_WRAPPED', 'fb')).readonly().nullable()],
      ['a union', z.union([z.string().default(envDefault('FIX_WRAPPED', 'fb')), z.number()])],
      [
        'an intersection',
        z.intersection(z.string().default(envDefault('FIX_WRAPPED', 'fb')), z.string().default('fb')),
      ],
    ];

    it.each(wrappedDefaults)('names the variable of an env default inside %s', (_name, wrapped) => {
      expect(fieldOf('wrapped', undefined, z.object({ wrapped }))).toMatchObject({
        default: 'fb',
        envNames: ['FIX_WRAPPED'],
      });
    });

    it.each(wrappedDefaults)(
      'gives an env default inside %s no default while its variable is set',
      (_name, wrapped) => {
        vi.stubEnv('FIX_WRAPPED', 'plain-but-private');

        const field = fieldOf('wrapped', undefined, z.object({ wrapped }));

        expect(field).not.toHaveProperty('default');
        expect(field).toMatchObject({ envNames: ['FIX_WRAPPED'] });
      },
    );

    it.each<[string, ZodTypeAny]>([
      ['an array', z.array(z.string().default(envDefault('FIX_WRAPPED', 'fb')))],
      ['a record', z.record(z.string().default(envDefault('FIX_WRAPPED', 'fb')))],
    ])('names the variable of an env default inside the elements of %s', (_name, wrapped) => {
      expect(fieldOf('wrapped', undefined, z.object({ wrapped }))).toMatchObject({ envNames: ['FIX_WRAPPED'] });
    });

    it('names each variable one time when two defaults of a setting read it', () => {
      const wrapped = z.union([
        z.string().default(envDefault(['FIX_WRAPPED', 'FIX_OTHER'], 'fb')),
        z.string().default(envDefault('FIX_WRAPPED', 'fb')),
      ]);

      expect(fieldOf('wrapped', undefined, z.object({ wrapped }))).toMatchObject({
        envNames: ['FIX_WRAPPED', 'FIX_OTHER'],
      });
    });

    it('gives a keepEmpty env default no default while its variable is empty', () => {
      vi.stubEnv('FIX_KEPT', '');
      const kept = z.object({
        prefix: z.string().default(envParsed('FIX_KEPT', (raw) => raw, 'fb', { keepEmpty: true })),
      });

      expect(fieldOf('prefix', undefined, kept)).toMatchObject({ envNames: ['FIX_KEPT'] });
      expect(fieldOf('prefix', undefined, kept)).not.toHaveProperty('default');
    });

    it('returns the fallback of an env default whose parse rejects the text of the variable', () => {
      vi.stubEnv('FIX_COUNT', 'plain-but-private');
      const parsed = z.object({
        count: z.number().default(envParsed('FIX_COUNT', (raw) => (/^\d+$/.test(raw) ? Number(raw) : undefined), 3)),
      });

      const field = fieldOf('count', undefined, parsed);

      expect(field).toMatchObject({ default: 3, envNames: ['FIX_COUNT'] });
      expect(JSON.stringify(field)).not.toContain('plain-but-private');
    });

    it('gives an env default whose parse accepts the text of the variable no default', () => {
      vi.stubEnv('FIX_COUNT', '7');
      const parsed = z.object({
        count: z.number().default(envParsed('FIX_COUNT', (raw) => (/^\d+$/.test(raw) ? Number(raw) : undefined), 3)),
      });

      expect(fieldOf('count', undefined, parsed)).not.toHaveProperty('default');
    });

    it('marks an env default whose parse throws as required, with no default and no error text', () => {
      vi.stubEnv('FIX_COUNT', 'plain-but-private');
      const throwing = z.object({
        count: z.number().default(
          envParsed<number>(
            'FIX_COUNT',
            (raw) => {
              throw new Error(`hunter2 ${raw}`);
            },
            3,
          ),
        ),
      });

      const field = fieldOf('count', undefined, throwing);

      expect(field).toMatchObject({ required: true, envNames: ['FIX_COUNT'] });
      expect(field).not.toHaveProperty('default');
      expect(JSON.stringify(field)).not.toMatch(/hunter2|plain-but-private/);
    });

    it('gives an env default with an empty fallback no default', () => {
      expect(fieldOf('zone')).toMatchObject({ envNames: ['FIX_ZONE'] });
      expect(fieldOf('zone')).not.toHaveProperty('default');
    });

    it('names the variables of a secret setting and never its default', () => {
      vi.stubEnv('FIX_TOKEN', SECRET);

      const field = fieldOf('token');

      expect(field).toMatchObject({ secret: true, envNames: ['FIX_TOKEN'] });
      expect(field).not.toHaveProperty('default');
      expect(JSON.stringify(field)).not.toContain(SECRET);
    });

    it('never holds the fallback of a secret env default', () => {
      expect(JSON.stringify(fieldOf('token'))).not.toContain('fallback-s3cret');
    });

    it.each(['name', 'region', 'password'])('gives %s, which no variable supplies, no variable names', (key) => {
      expect(fieldOf(key)).not.toHaveProperty('envNames');
    });

    it('omits a default that holds a URL with credentials', () => {
      const field = fieldOf('database', entryOf(complete));

      expect(field).not.toHaveProperty('default');
      expect(field).toMatchObject({ value: 'postgres://db.example.test/hub', credentialsRemoved: true });
      expect(JSON.stringify(field)).not.toContain('hunter2');
    });

    it('omits a default that an env variable supplies with URL credentials', () => {
      vi.stubEnv('FIX_ENDPOINT', 'https://ops:hunter2@api.example.test');

      const field = fieldOf('endpoint');

      expect(field).not.toHaveProperty('default');
      expect(JSON.stringify(field)).not.toContain('hunter2');
    });

    it('marks a setting whose default throws as required, with no default and no error text', () => {
      const throwing = z.object({
        broken: z.number().default(() => {
          throw new Error('hunter2');
        }),
      });

      const field = fieldOf('broken', undefined, throwing);

      expect(field).toMatchObject({ kind: 'number', required: true });
      expect(field).not.toHaveProperty('default');
      expect(JSON.stringify(field)).not.toContain('hunter2');
    });
  });

  it('returns no field for a plugin without a settings schema', () => {
    const document = buildSettingsDocument(fixturePackage({}), entryOf({ stale: 1 }), {}, true);

    expect(document).toEqual({
      pluginId: 'fix',
      enabled: true,
      hasSchema: false,
      fields: [],
      ignoredSettings: ['stale'],
    });
  });

  it('returns no field for a package whose manifest the hub did not load', () => {
    const document = buildSettingsDocument(fixturePackage(undefined), undefined, {}, false);

    expect(document).toEqual({ pluginId: 'fix', enabled: false, hasSchema: false, fields: [], ignoredSettings: [] });
  });
});
