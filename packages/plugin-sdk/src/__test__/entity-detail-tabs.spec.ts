import { describe, expect, it, vi } from 'vitest';

import {
  applicableEntityDetailTabs,
  entityDetailTabAppliesKey,
  entityDetailTabs,
  findEntityDetailTab,
  readEntityDetailTabApplies,
  type EntityDetailTab,
} from '../entity-detail-tabs';
import { ENTITY_DETAIL_TAB_APPLIES_QUERY_KEY, type EntityDetailTabsContribution } from '../slots';

const Page = () => null;

function tab(overrides: Partial<EntityDetailTabsContribution> = {}): EntityDetailTabsContribution {
  return { entity: 'device', segment: 'power-graph', label: 'Power graph', component: Page, ...overrides };
}

const allowAll = () => true;

function powerTab(contribution: EntityDetailTabsContribution = tab()): EntityDetailTab {
  return { name: contribution.label, segment: `plugin/power/${contribution.segment}`, pluginId: 'power', contribution };
}

describe('entityDetailTabs', () => {
  it('lists the tabs of one entity with the plugin path as the segment', () => {
    const entries = [
      { pluginId: 'power', contribution: tab() },
      { pluginId: 'zonal', contribution: tab({ entity: 'zone', segment: 'capacity', label: 'Capacity' }) },
      { pluginId: 'audit', contribution: tab({ segment: 'audit', label: 'Audit' }) },
    ];

    const tabs = entityDetailTabs(entries, 'device', allowAll, false);

    expect(tabs.map(({ name, segment, pluginId }) => ({ name, segment, pluginId }))).toEqual([
      { name: 'Power graph', segment: 'plugin/power/power-graph', pluginId: 'power' },
      { name: 'Audit', segment: 'plugin/audit/audit', pluginId: 'audit' },
    ]);
  });

  it('leaves out a tab whose permission the member does not hold', () => {
    const entries = [
      { pluginId: 'power', contribution: tab({ requiredPermission: { resource: 'device', action: 'power-control' } }) },
      { pluginId: 'audit', contribution: tab({ segment: 'audit', label: 'Audit' }) },
    ];
    const can = (resource: string, action: string) => resource === 'device' && action === 'read';

    expect(entityDetailTabs(entries, 'device', can, false).map((entry) => entry.pluginId)).toEqual(['audit']);
  });

  it('leaves out every gated tab while permissions load', () => {
    const entries = [
      { pluginId: 'power', contribution: tab({ requiredPermission: { resource: 'device', action: 'read' } }) },
      { pluginId: 'audit', contribution: tab({ segment: 'audit', label: 'Audit' }) },
    ];

    expect(entityDetailTabs(entries, 'device', allowAll, true).map((entry) => entry.pluginId)).toEqual(['audit']);
  });

  it('drops a contribution with a segment that holds a slash', () => {
    const entries = [
      { pluginId: 'power', contribution: tab({ segment: 'graphs/power' }) },
      { pluginId: 'upper', contribution: tab({ segment: 'Power' }) },
      { pluginId: 'empty', contribution: tab({ segment: '' }) },
      { pluginId: 'raw', contribution: 'not a contribution' },
    ];

    expect(entityDetailTabs(entries, 'device', allowAll, false)).toEqual([]);
  });

  it('drops a contribution whose component is not a component', () => {
    const entries = [
      { pluginId: 'power', contribution: { ...tab(), component: 'not a component' } },
      { pluginId: 'missing', contribution: { entity: 'device', segment: 'gone', label: 'Gone' } },
      { pluginId: 'memo', contribution: { ...tab({ segment: 'memo' }), component: { $$typeof: Symbol.for('react.memo') } } },
      { pluginId: 'array-component', contribution: { ...tab({ segment: 'array-component' }), component: [] } },
      { pluginId: 'audit', contribution: tab({ segment: 'audit', label: 'Audit' }) },
    ];

    expect(entityDetailTabs(entries, 'device', allowAll, false).map((entry) => entry.pluginId)).toEqual([
      'memo',
      'audit',
    ]);
  });
});

describe('entityDetailTabs arrays', () => {
  it('drops an array that carries the fields of a contribution', () => {
    const entries = [{ pluginId: 'array', contribution: Object.assign([], tab({ segment: 'array' })) }];

    expect(entityDetailTabs(entries, 'device', allowAll, false)).toEqual([]);
    expect(findEntityDetailTab(entries, 'device', 'array', 'array')).toBeUndefined();
  });
});

describe('findEntityDetailTab', () => {
  const power = tab();
  const entries = [{ pluginId: 'power', contribution: power }];

  it('finds the contribution of one plugin segment', () => {
    expect(findEntityDetailTab(entries, 'device', 'power', 'power-graph')).toBe(power);
  });

  it('finds no tab for another entity, plugin or segment', () => {
    expect(findEntityDetailTab(entries, 'zone', 'power', 'power-graph')).toBeUndefined();
    expect(findEntityDetailTab(entries, 'device', 'other', 'power-graph')).toBeUndefined();
    expect(findEntityDetailTab(entries, 'device', 'power', 'missing')).toBeUndefined();
  });

  it('finds no tab for an invalid contribution', () => {
    expect(findEntityDetailTab([{ pluginId: 'power', contribution: { segment: 'power-graph' } }], 'device', 'power', 'power-graph')).toBeUndefined();
  });
});

describe('entityDetailTabAppliesKey', () => {
  it('keys the answer on the plugin, the segment, the entity and the organization', () => {
    expect(entityDetailTabAppliesKey(powerTab(), 'd-1', 'org-1')).toEqual([
      ENTITY_DETAIL_TAB_APPLIES_QUERY_KEY,
      'power',
      'power-graph',
      'd-1',
      'org-1',
    ]);
  });
});

describe('readEntityDetailTabApplies', () => {
  const signal = new AbortController().signal;

  it('asks applies with the entity, the organization and the signal', async () => {
    const applies = vi.fn().mockResolvedValue(false);

    await expect(readEntityDetailTabApplies(powerTab(tab({ applies })), { entityId: 'd-1', organizationId: 'org-1', signal })).resolves.toBe(
      false,
    );
    expect(applies).toHaveBeenCalledWith({ entityId: 'd-1', organizationId: 'org-1', signal });
  });

  it('applies for a tab with no applies', async () => {
    await expect(readEntityDetailTabApplies(powerTab(), { entityId: 'd-1', organizationId: 'org-1', signal })).resolves.toBe(true);
  });

  it('rejects when applies rejects', async () => {
    const applies = vi.fn().mockRejectedValue(new Error('down'));

    await expect(
      readEntityDetailTabApplies(powerTab(tab({ applies })), { entityId: 'd-1', organizationId: 'org-1', signal }),
    ).rejects.toThrow('down');
  });
});

describe('applicableEntityDetailTabs', () => {
  const applies = () => Promise.resolve(true);
  const tabs = entityDetailTabs(
    [
      { pluginId: 'always', contribution: tab({ segment: 'always' }) },
      { pluginId: 'yes', contribution: tab({ segment: 'yes', applies }) },
      { pluginId: 'no', contribution: tab({ segment: 'no', applies }) },
      { pluginId: 'loading', contribution: tab({ segment: 'loading', applies }) },
      { pluginId: 'failed', contribution: tab({ segment: 'failed', applies }) },
    ],
    'device',
    allowAll,
    false,
  );

  it('lists a tab with no applies and a tab whose answer is yes', () => {
    const answers = [{ data: undefined }, { data: true }, { data: false }, { data: undefined }, undefined];

    expect(applicableEntityDetailTabs(tabs, answers).map((entry) => entry.pluginId)).toEqual(['always', 'yes']);
  });
});
