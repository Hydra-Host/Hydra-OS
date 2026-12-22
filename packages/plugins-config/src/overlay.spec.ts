import { describe, expect, it } from 'vitest';

import {
  assertDistinctOverlayKeys,
  invalidOverlayGrants,
  OVERLAY_KINDS,
  overlayEntry,
  overlayGrants,
  overlayKey,
  overlayVariable,
  readOverlay,
  unmatchedOverlayVariables,
} from './overlay.js';

describe('overlay', () => {
  it('maps a manifest id to its variable key', () => {
    expect(overlayKey('email-mailgun')).toBe('EMAIL_MAILGUN');
    expect(overlayKey('acme.foo/v2')).toBe('ACME_FOO_V2');
  });

  it('labels a settings-only overlay entry with the SETTINGS variable', () => {
    const entry = overlayEntry('@example/plugin-foo', 'foo', {
      settings: { timeout: 5000 },
      variables: ['HYDRAOS_PLUGIN_FOO_SETTINGS'],
    });
    expect(entry.sources).toEqual({
      package: 'HYDRAOS_PLUGIN_FOO_SETTINGS',
      settings: { timeout: 'HYDRAOS_PLUGIN_FOO_SETTINGS' },
    });
  });

  it('labels an aliased variable with its alias', () => {
    const entry = overlayEntry(
      '@hydrahost/managed-edition',
      'managed-edition',
      { enabled: false, variables: ['HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED'] },
      (variable) => (variable === 'HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED' ? 'HH_FORCE_BOSS' : variable),
    );
    expect(entry.sources).toEqual({ package: 'HH_FORCE_BOSS', enabled: 'HH_FORCE_BOSS', settings: {} });
  });

  it('reads ENABLED and SETTINGS for one key', () => {
    const overlay = readOverlay({
      HYDRAOS_PLUGIN_EMAIL_MAILGUN_ENABLED: ' False ',
      HYDRAOS_PLUGIN_EMAIL_MAILGUN_SETTINGS: '{"domain":"mg.example.com","retries":3}',
    });
    expect([...overlay.keys()]).toEqual(['EMAIL_MAILGUN']);
    expect(overlay.get('EMAIL_MAILGUN')).toEqual({
      enabled: false,
      settings: { domain: 'mg.example.com', retries: 3 },
      variables: ['HYDRAOS_PLUGIN_EMAIL_MAILGUN_ENABLED', 'HYDRAOS_PLUGIN_EMAIL_MAILGUN_SETTINGS'],
    });
  });

  it('reads SETTINGS without ENABLED for one key', () => {
    const overlay = readOverlay({ HYDRAOS_PLUGIN_FOO_SETTINGS: '{"timeout":5000}' });
    expect(overlay.get('FOO')).toEqual({ settings: { timeout: 5000 }, variables: ['HYDRAOS_PLUGIN_FOO_SETTINGS'] });
  });

  it('rejects an ENABLED value other than true or false', () => {
    expect(() => readOverlay({ HYDRAOS_PLUGIN_FOO_ENABLED: 'yes' })).toThrow(
      'HYDRAOS_PLUGIN_FOO_ENABLED must be true or false, got "yes"',
    );
  });

  it('rejects SETTINGS that are not a JSON object', () => {
    expect(() => readOverlay({ HYDRAOS_PLUGIN_FOO_SETTINGS: '["a"]' })).toThrow(
      'HYDRAOS_PLUGIN_FOO_SETTINGS is not a JSON object',
    );
    expect(() => readOverlay({ HYDRAOS_PLUGIN_FOO_SETTINGS: '{"token": secret-value}' })).toThrow(
      /^HYDRAOS_PLUGIN_FOO_SETTINGS is not a JSON object: invalid JSON$/,
    );
    expect(() => readOverlay({ HYDRAOS_PLUGIN_FOO_SETTINGS: 'null' })).toThrow(
      'HYDRAOS_PLUGIN_FOO_SETTINGS is not a JSON object',
    );
  });

  it('reads GRANTS as a comma list of items', () => {
    expect(readOverlay({ HYDRAOS_PLUGIN_FOO_GRANTS: 'gate:x, db:full,' }).get('FOO')).toEqual({
      grants: ['gate:x', 'db:full'],
      variables: ['HYDRAOS_PLUGIN_FOO_GRANTS'],
    });
  });

  it('labels each overlay grant with the GRANTS variable of the plugin', () => {
    const value = { grants: ['gate:x' as const], variables: ['HYDRAOS_PLUGIN_FOO_BAR_GRANTS'] };

    expect(overlayGrants('foo-bar', value)).toEqual([
      { pluginId: 'foo-bar', item: 'gate:x', layer: 'HYDRAOS_PLUGIN_FOO_BAR_GRANTS' },
    ]);
    expect(overlayGrants('foo-bar', { variables: [] })).toEqual([]);
  });

  it('keeps the valid GRANTS items and records the pieces that are not kind:value', () => {
    const overlay = readOverlay({ HYDRAOS_PLUGIN_FOO_GRANTS: 'gate:x, redis ,db:full,' });

    expect(overlay.get('FOO')).toEqual({
      grants: ['gate:x', 'db:full'],
      invalidGrants: ['redis'],
      variables: ['HYDRAOS_PLUGIN_FOO_GRANTS'],
    });
    expect(invalidOverlayGrants(overlay)).toEqual([{ variable: 'HYDRAOS_PLUGIN_FOO_GRANTS', piece: 'redis' }]);
    expect(invalidOverlayGrants(readOverlay({ HYDRAOS_PLUGIN_FOO_GRANTS: 'gate:x' }))).toEqual([]);
  });

  it('records a repeated malformed GRANTS piece one time', () => {
    const overlay = readOverlay({ HYDRAOS_PLUGIN_FOO_GRANTS: 'full,redis,full' });

    expect(invalidOverlayGrants(overlay)).toEqual([
      { variable: 'HYDRAOS_PLUGIN_FOO_GRANTS', piece: 'full' },
      { variable: 'HYDRAOS_PLUGIN_FOO_GRANTS', piece: 'redis' },
    ]);
  });

  it('fails when two ids map to one key', () => {
    expect(() => assertDistinctOverlayKeys(['foo-bar', 'foo_bar'])).toThrow(
      'plugin ids "foo-bar" and "foo_bar" both map to HYDRAOS_PLUGIN_FOO_BAR_*; rename one',
    );
    expect(() => assertDistinctOverlayKeys(['foo-bar', 'baz', 'foo-bar'])).not.toThrow();
  });

  it('lists the variables no id matches', () => {
    const overlay = readOverlay({
      HYDRAOS_PLUGIN_FOO_ENABLED: 'true',
      HYDRAOS_PLUGIN_BAR_ENABLED: 'false',
      HYDRAOS_PLUGIN_BAR_SETTINGS: '{}',
    });
    expect(unmatchedOverlayVariables(overlay, ['foo'])).toEqual([
      'HYDRAOS_PLUGIN_BAR_ENABLED',
      'HYDRAOS_PLUGIN_BAR_SETTINGS',
    ]);
    expect(unmatchedOverlayVariables(overlay, ['foo', 'bar'])).toEqual([]);
  });

  it('treats a blank ENABLED or SETTINGS value as unset', () => {
    expect(readOverlay({ HYDRAOS_PLUGIN_FOO_ENABLED: '', HYDRAOS_PLUGIN_FOO_SETTINGS: '  ' }).size).toBe(0);
  });

  it('ignores variables outside the HYDRAOS_PLUGIN_ prefix', () => {
    const overlay = readOverlay({
      BRIDGE_PLUGIN_FOO_ENABLED: 'yes',
      HYDRAOS_CONFIG: '/etc/hydraos/hydraos.config.json',
      HYDRAOS_PLUGINS_SETTINGS: 'nope',
      PATH: '/usr/bin',
    });
    expect(overlay.size).toBe(0);
  });

  it('reads a variable of each kind under the name that overlayVariable builds', () => {
    const env = Object.fromEntries(OVERLAY_KINDS.map((kind) => [overlayVariable('hello-world', kind), 'true']));

    expect(Object.keys(env)).toEqual([
      'HYDRAOS_PLUGIN_HELLO_WORLD_ENABLED',
      'HYDRAOS_PLUGIN_HELLO_WORLD_SETTINGS',
      'HYDRAOS_PLUGIN_HELLO_WORLD_GRANTS',
    ]);
    for (const kind of OVERLAY_KINDS) {
      const name = overlayVariable('hello-world', kind);
      const value = kind === 'SETTINGS' ? '{"a":1}' : kind === 'GRANTS' ? 'db:full' : 'true';
      expect(readOverlay({ [name]: value }).get('HELLO_WORLD')?.variables).toEqual([name]);
    }
  });
});
