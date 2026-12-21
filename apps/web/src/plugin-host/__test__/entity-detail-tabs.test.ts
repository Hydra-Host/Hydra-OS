import { entityDetailTabs, type EntityDetailTabsContribution } from '@hydrahost/plugin-sdk';
import { describe, expect, it } from 'vitest';

import { activePluginDetailTab, isPluginDetailPath, resolveActiveDetailTab } from '../entity-detail-tabs';

const Page = () => null;

function tab(overrides: Partial<EntityDetailTabsContribution> = {}): EntityDetailTabsContribution {
  return { entity: 'device', segment: 'power-graph', label: 'Power graph', component: Page, ...overrides };
}

const allowAll = () => true;

describe('activePluginDetailTab', () => {
  it('finds the active plugin tab by the whole path', () => {
    const tabs = entityDetailTabs(
      [
        { pluginId: 'power', contribution: tab() },
        { pluginId: 'audit', contribution: tab({ segment: 'audit', label: 'Audit' }) },
      ],
      'device',
      allowAll,
      false,
    );
    const base = '/dcim/servers/d-1';

    expect(activePluginDetailTab(`${base}/plugin/audit/audit`, base, tabs)?.pluginId).toBe('audit');
    expect(activePluginDetailTab(`${base}/plugin/power/power-graph/`, base, tabs)?.pluginId).toBe('power');
    expect(activePluginDetailTab(`${base}/plugin/power/other`, base, tabs)).toBeUndefined();
    expect(activePluginDetailTab(`${base}/networking`, base, tabs)).toBeUndefined();
    expect(activePluginDetailTab('/dcim/zones/z-1/plugin/audit/audit', base, tabs)).toBeUndefined();
  });
});

describe('resolveActiveDetailTab', () => {
  const base = '/dcim/servers/d-1';
  const hostTabs = [
    { name: 'Overview', segment: '' },
    { name: 'Networking', segment: 'networking' },
  ];
  const pluginTabs = entityDetailTabs([{ pluginId: 'power', contribution: tab() }], 'device', allowAll, false);

  it('finds a host tab by its first segment', () => {
    expect(resolveActiveDetailTab(`${base}/networking`, base, hostTabs, pluginTabs)?.name).toBe('Networking');
  });

  it('finds the landing tab on the base path', () => {
    expect(resolveActiveDetailTab(base, base, hostTabs, pluginTabs)?.name).toBe('Overview');
    expect(resolveActiveDetailTab(`${base}/`, base, hostTabs, pluginTabs)?.name).toBe('Overview');
  });

  it('finds a plugin tab by its whole path', () => {
    expect(resolveActiveDetailTab(`${base}/plugin/power/power-graph`, base, hostTabs, pluginTabs)?.name).toBe(
      'Power graph',
    );
  });

  it('finds no tab for a plugin path that no tab matches', () => {
    expect(resolveActiveDetailTab(`${base}/plugin/power/other`, base, hostTabs, pluginTabs)).toBeUndefined();
    expect(resolveActiveDetailTab(`${base}/plugin/audit/audit`, base, hostTabs, pluginTabs)).toBeUndefined();
  });
});

describe('isPluginDetailPath', () => {
  const base = '/dcim/servers/d-1';

  it('is true only below the plugin segment of the base path', () => {
    expect(isPluginDetailPath(`${base}/plugin/power/power-graph`, base)).toBe(true);
    expect(isPluginDetailPath(`${base}/networking`, base)).toBe(false);
    expect(isPluginDetailPath(base, base)).toBe(false);
    expect(isPluginDetailPath('/dcim/zones/z-1/plugin/power/power-graph', base)).toBe(false);
  });
});
