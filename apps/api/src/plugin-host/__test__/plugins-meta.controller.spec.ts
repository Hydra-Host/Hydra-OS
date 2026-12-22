import { PLUGIN_ENABLED_IDS } from '@hydrahost/plugin-sdk';
import type { ContractBindingTable, PluginSettingsDocument } from '@hydrahost/plugins-config';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { PluginStatus } from '@repo/api-client';
import { describe, expect, it, vi } from 'vitest';

import { ContextService } from '../../common/context/context.service';
import { PluginsMetaController } from '../plugins-meta.controller';
import { PluginsMetaService } from '../plugins-meta.service';

const STATUS = vi.hoisted(
  (): Omit<PluginStatus, 'bindings' | 'notices' | 'management'> & Required<Pick<PluginStatus, 'management'>> => ({
    sdkVersion: '1.0.0',
    configLayers: [{ kind: 'operator-file', spec: '/etc/hydraos/hydraos.config.json' }],
    plugins: [
      {
        id: 'analytics',
        package: '@hydrahost/plugin-analytics',
        version: '0.1.0',
        installedIn: 'hub',
        enabled: true,
        reason: 'default-on',
        settingSources: { token: 'env:ANALYTICS_TOKEN' },
        ignoredSettings: [],
        spokeParts: { zoneController: false, agent: false },
      },
    ],
    grants: [],
    management: 'off',
  }),
);

const BINDINGS = vi.hoisted(
  (): ContractBindingTable => ({
    rows: [
      {
        contract: 'hydraos/lead-capture/v1',
        cardinality: 'one',
        runsOn: 'web',
        provider: 'hubspot-leads',
        candidates: ['hubspot-leads', 'salesforce-leads'],
        reason: 'prefer',
        layer: '/etc/hydraos/hydraos.config.json',
        definedBy: 'hydraos',
        slots: ['inventory-page-extras'],
      },
      {
        contract: 'hydraos/operator-policy/v1',
        cardinality: 'one',
        runsOn: 'hub',
        provider: 'managed-edition',
        candidates: ['managed-edition'],
        reason: 'bind',
        layer: '@hydrahost/managed-edition/preset',
        definedBy: 'hydraos',
        slots: [],
      },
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
    problems: [
      { level: 'fail', code: 'B5', message: 'hydraos/geocoder/v1 takes one provider' },
      { level: 'info', code: 'I4', message: 'plugin acme-scorer provides "acme-crm/lead-scorer/v1"' },
      { level: 'warn', code: 'W1', message: '"hydraos/sdn-provider/v1" has 2 candidates (arista-cvp, netris)' },
    ],
    configFile: undefined,
  }),
);

const SETTINGS = vi.hoisted(
  (): PluginSettingsDocument => ({
    pluginId: 'analytics',
    enabled: true,
    hasSchema: true,
    fields: [
      {
        key: 'token',
        kind: 'string',
        secret: true,
        needsGrantsWrite: false,
        required: false,
        envNames: ['ANALYTICS_TOKEN'],
        set: true,
        source: 'env:ANALYTICS_TOKEN',
      },
      {
        key: 'region',
        kind: 'string',
        secret: false,
        needsGrantsWrite: false,
        required: false,
        default: 'us',
        set: true,
        source: '/etc/hydraos/hydraos.config.json',
        value: 'eu',
      },
    ],
    ignoredSettings: [],
  }),
);

vi.mock(import('@hydrahost/plugins-config'), async (importOriginal) => ({
  ...(await importOriginal()),
  frontendKinds: new Map<string, 'bundled'>([
    ['analytics', 'bundled'],
    ['operator-hub', 'bundled'],
  ]),
  enabledFrontendPlugins: [
    { id: 'analytics', version: '0.1.0', operatorOnly: false },
    { id: 'operator-hub', version: '0.2.0', operatorOnly: true },
  ],
  pluginStatus: STATUS,
  contractBindings: BINDINGS,
  pluginSettings: (pluginId: string) => (pluginId === SETTINGS.pluginId ? SETTINGS : undefined),
}));

const settingsRequest = (pluginId: string) => ({ headers: {}, params: { pluginId } });

async function controller(
  facts: {
    isInstanceOperator?: boolean;
    isOperatorAudience?: boolean;
    isStaff?: boolean;
    organizationId?: string;
  } = {},
): Promise<PluginsMetaController> {
  const { isInstanceOperator = false, isOperatorAudience = false, isStaff = false, organizationId = 'org-1' } = facts;
  const module = await Test.createTestingModule({
    controllers: [PluginsMetaController],
    providers: [
      PluginsMetaService,
      {
        provide: ContextService,
        useValue: {
          isInstanceOperator,
          isOperatorAudience,
          isStaff,
          organizationId,
          requireOperatorAudience: () => {
            if (!isOperatorAudience) {
              throw new ForbiddenException('This action is restricted to the instance operator and staff');
            }
          },
        },
      },
      { provide: PLUGIN_ENABLED_IDS, useValue: new Set(['analytics', 'nomad', 'operator-hub']) },
    ],
  }).compile();
  return module.get(PluginsMetaController);
}

describe('PluginsMetaController', () => {
  it('returns the frontend kind and version of each enabled plugin with a frontend', async () => {
    const handler = await (await controller()).getEnabledPlugins();
    const response = await handler({ headers: {} });

    expect(response).toEqual({
      status: 200,
      body: {
        pluginIds: ['analytics', 'nomad', 'operator-hub'],
        frontendKinds: { analytics: 'bundled', 'operator-hub': 'bundled' },
        plugins: [
          { id: 'analytics', version: '0.1.0', operatorOnly: false },
          { id: 'operator-hub', version: '0.2.0', operatorOnly: true },
        ],
        bindings: [
          {
            contract: 'hydraos/lead-capture/v1',
            provider: 'hubspot-leads',
            candidates: ['hubspot-leads', 'salesforce-leads'],
            slots: ['inventory-page-extras'],
          },
        ],
      },
    });
  });

  it('returns the audience facts of the caller', async () => {
    const handler = await (
      await controller({ isInstanceOperator: true, isOperatorAudience: true })
    ).getPluginHostContext();
    const response = await handler({ headers: {} });

    expect(response).toEqual({
      status: 200,
      body: { isInstanceOperator: true, isOperatorAudience: true, isStaff: false, organizationId: 'org-1' },
    });
  });

  it('reports a staff caller that is not the instance operator', async () => {
    const handler = await (
      await controller({ isOperatorAudience: true, isStaff: true, organizationId: 'org-staff' })
    ).getPluginHostContext();
    const response = await handler({ headers: {} });

    expect(response).toEqual({
      status: 200,
      body: { isInstanceOperator: false, isOperatorAudience: true, isStaff: true, organizationId: 'org-staff' },
    });
  });

  it('returns the plugin status to a staff caller that is not the instance operator', async () => {
    const handler = await (await controller({ isOperatorAudience: true, isStaff: true })).getPluginStatus();
    const response = await handler({ headers: {} });

    expect(response).toMatchObject({ status: 200, body: { sdkVersion: STATUS.sdkVersion } });
  });

  it('returns the plugin status to the instance operator', async () => {
    const handler = await (await controller({ isInstanceOperator: true, isOperatorAudience: true })).getPluginStatus();
    const response = await handler({ headers: {} });

    expect(response).toEqual({
      status: 200,
      body: {
        ...STATUS,
        bindings: BINDINGS.rows,
        notices: [
          { level: 'info', code: 'I4', message: 'plugin acme-scorer provides "acme-crm/lead-scorer/v1"' },
          { level: 'warn', code: 'W1', message: '"hydraos/sdn-provider/v1" has 2 candidates (arista-cvp, netris)' },
        ],
      },
    });
  });

  it('refuses the plugin status to every other caller', async () => {
    const handler = await (await controller({ isOperatorAudience: false })).getPluginStatus();

    await expect(handler({ headers: {} })).rejects.toThrow(ForbiddenException);
  });

  it('returns the settings of a plugin to the operator audience', async () => {
    const handler = await (await controller({ isOperatorAudience: true, isStaff: true })).getPluginSettings();
    const response = await handler(settingsRequest('analytics'));

    expect(response).toEqual({ status: 200, body: SETTINGS });
  });

  it('refuses the settings of a plugin to every other caller', async () => {
    const handler = await (await controller({ isOperatorAudience: false })).getPluginSettings();

    await expect(handler(settingsRequest('analytics'))).rejects.toThrow(ForbiddenException);
  });

  it('refuses the settings of an unknown plugin to another caller before it reports that the id is unknown', async () => {
    const handler = await (await controller({ isOperatorAudience: false })).getPluginSettings();

    await expect(handler(settingsRequest('absent'))).rejects.toThrow(ForbiddenException);
  });

  it('answers not found for the settings of an unknown plugin id', async () => {
    const handler = await (await controller({ isOperatorAudience: true })).getPluginSettings();

    await expect(handler(settingsRequest('absent'))).rejects.toThrow(NotFoundException);
  });
});
