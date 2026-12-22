import { CAPABILITY_KINDS, declaredCapabilities, secretSetting } from '@hydrahost/plugin-sdk';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import type { ZodTypeAny } from 'zod';

import { settingsFieldRows, snapshotRegistry, unmarkedSecretNames } from './registry-snapshot.js';
import { capabilitiesOf, type PluginCapabilities } from './resolve-grants.js';

const { z }: typeof import('zod') = createRequire(import.meta.url)('zod');

function rowsOf(configSchema: ZodTypeAny) {
  return settingsFieldRows([{ plugin: { id: 'acme', version: '1.0.0', configSchema }, enabled: true, settings: {} }]);
}

describe('settingsFieldRows', () => {
  it('names a nested key that looks like a credential by its dotted path', () => {
    const rows = rowsOf(
      z.object({
        upstream: z.object({ host: z.string(), auth: z.object({ password: z.string() }).optional() }),
        region: z.string(),
      }),
    );

    expect(rows.map((row) => row.name)).toEqual([
      'acme.region',
      'acme.upstream',
      'acme.upstream.auth',
      'acme.upstream.auth.password',
      'acme.upstream.host',
    ]);
    expect(unmarkedSecretNames(rows, [])).toEqual(['acme.upstream.auth.password']);
  });

  it.each([
    ['an array element', z.array(z.object({ apiKey: z.string() })).default([]), 'acme.field[].apiKey'],
    ['a record value', z.record(z.object({ token: z.string() })), 'acme.field.*.token'],
    ['a union option', z.union([z.string(), z.object({ secret: z.string() })]), 'acme.field.secret'],
    ['a transformed object', z.object({ passphrase: z.string() }).transform((value) => value), 'acme.field.passphrase'],
    ['a tuple item', z.tuple([z.string(), z.object({ credential: z.string() })]), 'acme.field[].credential'],
    [
      'an intersection',
      z.intersection(z.object({ a: z.string() }), z.object({ privateKey: z.string() })),
      'acme.field.privateKey',
    ],
  ])('finds a credential name in %s', (_name, field, expected) => {
    expect(unmarkedSecretNames(rowsOf(z.object({ field })), [])).toEqual([expected]);
  });

  it('names no settings key from the key schema of a map', () => {
    const rows = rowsOf(z.object({ field: z.map(z.object({ token: z.string() }), z.object({ host: z.string() })) }));

    expect(rows.map((row) => row.name)).toEqual(['acme.field', 'acme.field.*.host']);
  });

  it('accepts a nested credential name under a secret marker', () => {
    const rows = rowsOf(z.object({ upstream: secretSetting(z.object({ password: z.string() })) }));

    expect(rows).toEqual([
      { name: 'acme.upstream', secret: true, secretName: false },
      { name: 'acme.upstream.password', secret: true, secretName: true },
    ]);
    expect(unmarkedSecretNames(rows, [])).toEqual([]);
  });

  it('accepts a nested credential name that carries the marker itself', () => {
    const rows = rowsOf(z.object({ upstream: z.object({ host: z.string(), password: secretSetting(z.string()) }) }));

    expect(unmarkedSecretNames(rows, [])).toEqual([]);
  });

  it('accepts a nested credential name on the allowlist', () => {
    const rows = rowsOf(z.object({ cache: z.object({ sortKey: z.string() }) }));

    expect(unmarkedSecretNames(rows, [])).toEqual(['acme.cache.sortKey']);
    expect(unmarkedSecretNames(rows, ['acme.cache.sortKey'])).toEqual([]);
  });
});

describe('snapshotRegistry', () => {
  it('lists the granted public route ids as route:public items after the other items', () => {
    const capabilities = new Map<string, PluginCapabilities>([
      [
        'acme',
        {
          gates: ['test.gate'],
          csp: { connectSrc: ['https://api.example'] },
          dataAccess: true,
          publicRoutes: ['getOffers'],
          staffCsp: {},
        },
      ],
    ]);

    const rows = snapshotRegistry(
      [{ plugin: { id: 'acme', version: '1.0.0' }, enabled: true, settings: undefined }],
      capabilities,
    );

    expect(rows).toEqual([
      {
        id: 'acme',
        enabled: true,
        settings: undefined,
        grants: ['gate:test.gate', 'csp:https://api.example', 'db:full', 'route:public:getOffers'],
      },
    ]);
  });

  it('lists a granted staff source as a csp-staff item', () => {
    const capabilities = new Map<string, PluginCapabilities>([
      [
        'acme',
        {
          gates: [],
          csp: { connectSrc: ['https://api.example'] },
          dataAccess: false,
          publicRoutes: ['getOffers'],
          staffCsp: { connectSrc: ['https://ops.example'] },
        },
      ],
    ]);

    const rows = snapshotRegistry(
      [{ plugin: { id: 'acme', version: '1.0.0' }, enabled: true, settings: undefined }],
      capabilities,
    );

    expect(rows[0]?.grants).toEqual([
      'csp:https://api.example',
      'route:public:getOffers',
      'csp-staff:https://ops.example',
    ]);
  });

  it('lists each granted item of a manifest that declares every capability kind', () => {
    const manifest = {
      allowedGates: ['provision.authorize'],
      csp: { connectSrc: ['https://api.example'] },
      dataAccess: 'full',
      routePolicy: { default: 'tenant', public: ['getOffers'] },
      staffCsp: { connectSrc: ['https://ops.example'] },
    } satisfies Parameters<typeof capabilitiesOf>[0];
    const declared = declaredCapabilities(manifest);

    const rows = snapshotRegistry(
      [{ plugin: { id: 'acme', version: '1.0.0' }, enabled: true, settings: undefined }],
      new Map([['acme', capabilitiesOf(manifest, new Set(declared))]]),
    );

    expect(new Set(declared.map((item) => item.slice(0, item.indexOf(':'))))).toEqual(new Set(CAPABILITY_KINDS));
    expect(rows[0]?.grants).toEqual(declared);
  });
});
