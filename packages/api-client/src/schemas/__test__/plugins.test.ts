// Proves the operator plugin status schema accepts the documented body and keeps its closed code lists and required fields.
import { describe, expect, it } from 'vitest';
import { PluginStatusSchema } from '../plugins';

const STATUS = {
  sdkVersion: '1.0.0',
  configLayers: [
    { kind: 'preset', spec: '@hydrahost/preset-recommended', version: '0.1.0' },
    { kind: 'operator-file', spec: '/etc/hydraos/hydraos.config.json' },
    { kind: 'overlay', spec: 'HYDRAOS_PLUGIN_NOMAD_ENABLED' },
  ],
  plugins: [
    {
      id: 'nomad',
      package: '@hydrahost/plugin-nomad',
      version: '0.1.0',
      installedIn: 'hub',
      enabled: false,
      reason: 'layer-off',
      layer: 'HYDRAOS_PLUGIN_NOMAD_ENABLED',
      settingSources: { token: 'env:NOMAD_TOKEN' },
      ignoredSettings: [],
      spokeParts: { zoneController: false, agent: false },
    },
  ],
  bindings: [
    {
      contract: 'hydraos/geocoder/v1',
      cardinality: 'one',
      runsOn: 'hub',
      provider: 'mapbox-geocoding',
      candidates: ['mapbox-geocoding', 'opencage-geocoding'],
      reason: 'bind',
      layer: '/etc/hydraos/hydraos.config.json',
      definedBy: 'hydraos',
      slots: [],
    },
  ],
  notices: [
    {
      level: 'info',
      code: 'I4',
      message:
        'plugin acme-scorer provides "acme-crm/lead-scorer/v1", and no enabled plugin or core contract defines it. The provision is inert',
    },
  ],
  grants: [
    {
      pluginId: 'analytics',
      declared: ['gate:provision.authorize', 'db:full'],
      granted: ['gate:provision.authorize'],
      missing: ['db:full'],
      sources: { 'gate:provision.authorize': '/etc/hydraos/hydraos.config.json' },
    },
  ],
};

describe('PluginStatusSchema', () => {
  it('accepts a status document', () => {
    expect(PluginStatusSchema.parse(STATUS)).toEqual(STATUS);
  });

  it('accepts a plugin with a zone controller part and an agent part', () => {
    const plugins = [{ ...STATUS.plugins[0], spokeParts: { zoneController: true, agent: true } }];
    expect(PluginStatusSchema.parse({ ...STATUS, plugins }).plugins[0]?.spokeParts).toEqual({
      zoneController: true,
      agent: true,
    });
  });

  it('rejects a plugin row without its spoke parts or with a part missing', () => {
    const withoutParts = { ...STATUS.plugins[0], spokeParts: undefined };
    const partial = { ...STATUS.plugins[0], spokeParts: { zoneController: true } };
    expect(PluginStatusSchema.safeParse({ ...STATUS, plugins: [withoutParts] }).success).toBe(false);
    expect(PluginStatusSchema.safeParse({ ...STATUS, plugins: [partial] }).success).toBe(false);
  });

  it('rejects a reason code outside the closed list', () => {
    const plugins = [{ ...STATUS.plugins[0], reason: 'enabled' }];
    expect(PluginStatusSchema.safeParse({ ...STATUS, plugins }).success).toBe(false);
  });

  it('accepts the database layer kind, a management value and the booted revision', () => {
    const configLayers = [...STATUS.configLayers, { kind: 'database', spec: 'database' }];
    const status = { ...STATUS, configLayers, management: 'config', databaseRevision: 4 };
    expect(PluginStatusSchema.parse(status)).toEqual(status);
  });

  it('rejects a management value outside the closed list', () => {
    expect(PluginStatusSchema.safeParse({ ...STATUS, management: 'on' }).success).toBe(false);
  });

  it('rejects a config layer kind outside the closed list', () => {
    const configLayers = [{ kind: 'remote', spec: 'https://presets.example.com' }];
    expect(PluginStatusSchema.safeParse({ ...STATUS, configLayers }).success).toBe(false);
  });

  it('accepts a binding reason and a notice code that the schema does not list', () => {
    const bindings = [{ ...STATUS.bindings[0], reason: 'explicit-unbound', provider: null }];
    const notices = [{ ...STATUS.notices[0], code: 'I9' }];
    expect(PluginStatusSchema.safeParse({ ...STATUS, bindings, notices }).success).toBe(true);
  });

  it('rejects a status document without bindings, notices or grants', () => {
    const { bindings: _bindings, ...withoutBindings } = STATUS;
    const { notices: _notices, ...withoutNotices } = STATUS;
    const { grants: _grants, ...withoutGrants } = STATUS;
    expect(PluginStatusSchema.safeParse(withoutBindings).success).toBe(false);
    expect(PluginStatusSchema.safeParse(withoutNotices).success).toBe(false);
    expect(PluginStatusSchema.safeParse(withoutGrants).success).toBe(false);
  });

  it('rejects a fail-level notice', () => {
    const notices = [{ ...STATUS.notices[0], level: 'fail' }];
    expect(PluginStatusSchema.safeParse({ ...STATUS, notices }).success).toBe(false);
  });
});
