import { Puzzle } from 'lucide-react';
import { describe, expect, it } from 'vitest';

import type { NavIcon } from '@repo/ui/lib/nav';

import { viewerAudienceFacts } from '~/hooks/plugin-host-context-query';

import { buildPluginSections, resolvePluginNav } from '../build-plugin-sections';

const WalletIcon: NavIcon = () => null;

const canBillingRead = (resource: string, action: string) => resource === 'billing' && action === 'read';
const canFleetRead = (resource: string, action: string) => resource === 'fleet' && action === 'read';
const denyAll = () => false;

const billing = {
  pluginId: 'commerce',
  contribution: {
    label: 'Billing',
    to: '/billing',
    section: 'Account',
    requiredPermission: { resource: 'billing', action: 'read' },
  },
};

const docs = {
  pluginId: 'docs',
  contribution: {
    label: 'Docs',
    to: '/docs',
    section: 'Account',
  },
};

function titles(sections: ReturnType<typeof buildPluginSections>) {
  return sections.map((section) => ({
    title: section.title,
    items: section.items.map((item) => ({ title: item.title, url: item.url })),
  }));
}

describe('buildPluginSections', () => {
  it('excludes a gated entry when the member lacks permission', () => {
    expect(titles(buildPluginSections([billing], denyAll, false, 'tenant'))).toEqual([]);
  });

  it('excludes a gated entry while permissions are loading', () => {
    expect(titles(buildPluginSections([billing], canBillingRead, true, 'tenant'))).toEqual([]);
  });

  it('keeps unrestricted entries regardless of permission state', () => {
    expect(titles(buildPluginSections([docs], denyAll, true, 'tenant'))).toEqual([
      { title: 'Account', items: [{ title: 'Docs', url: '/docs' }] },
    ]);
  });

  it('drops a section when every entry is filtered out', () => {
    expect(titles(buildPluginSections([billing, billing], denyAll, false, 'tenant'))).toEqual([]);
  });

  it('keeps the section when a sibling unrestricted entry remains', () => {
    expect(titles(buildPluginSections([billing, docs], denyAll, false, 'tenant'))).toEqual([
      { title: 'Account', items: [{ title: 'Docs', url: '/docs' }] },
    ]);
  });

  it('promotes sectionIcon from a later entry when the first had none', () => {
    const [section] = buildPluginSections(
      [
        docs,
        {
          pluginId: 'commerce',
          contribution: { ...billing.contribution, sectionIcon: WalletIcon },
        },
      ],
      canBillingRead,
      false,
      'tenant',
    );
    expect(section?.icon).not.toBe(Puzzle);
  });

  it('keeps the first sectionIcon when a later entry also supplies one', () => {
    const first = {
      pluginId: 'docs',
      contribution: { ...docs.contribution, sectionIcon: WalletIcon },
    };
    const second = {
      pluginId: 'commerce',
      contribution: { ...billing.contribution, sectionIcon: WalletIcon },
    };
    const [section] = buildPluginSections([first, second], canBillingRead, false, 'tenant');
    const [onlyFirst] = buildPluginSections([first], canBillingRead, false, 'tenant');
    expect(section?.icon).toBe(onlyFirst?.icon);
  });

  it("carries an entry's tab pages onto its leaf", () => {
    const operator = {
      pluginId: 'operator-hub',
      contribution: {
        label: 'Operator',
        to: '/plugins/operator-hub/deployments',
        section: 'Business',
        tabs: [
          { label: 'All Deployments', to: '/plugins/operator-hub/deployments' },
          { label: 'Users', to: '/plugins/operator-hub/users' },
        ],
      },
    };
    expect(buildPluginSections([operator], denyAll, false, 'tenant')[0]?.items[0]?.tabs).toEqual([
      { title: 'All Deployments', url: '/plugins/operator-hub/deployments' },
      { title: 'Users', url: '/plugins/operator-hub/users' },
    ]);
  });

  it('lists an item with no view in the tenant view only', () => {
    expect(titles(buildPluginSections([docs], denyAll, false, 'tenant'))).toEqual([
      { title: 'Account', items: [{ title: 'Docs', url: '/docs' }] },
    ]);
    expect(titles(buildPluginSections([docs], denyAll, false, 'operator'))).toEqual([]);
  });

  it('lists an operator item in the operator view only', () => {
    const fleet = {
      pluginId: 'operator-hub',
      contribution: { label: 'Fleet', to: '/plugins/operator-hub/fleet', section: 'Fleet', view: 'operator' },
    };
    const gated = {
      pluginId: 'operator-hub',
      contribution: { ...fleet.contribution, label: 'Gated', to: '/plugins/operator-hub/gated', requiredPermission: { resource: 'fleet', action: 'read' } },
    };
    expect(titles(buildPluginSections([fleet, gated], canFleetRead, false, 'tenant'))).toEqual([]);
    expect(titles(buildPluginSections([fleet, gated, docs], canFleetRead, false, 'operator'))).toEqual([
      {
        title: 'Fleet',
        items: [
          { title: 'Fleet', url: '/plugins/operator-hub/fleet' },
          { title: 'Gated', url: '/plugins/operator-hub/gated' },
        ],
      },
    ]);
  });

  it('lists no ungated operator item for a viewer who holds no key of a gated operator item', () => {
    const fleet = {
      pluginId: 'operator-hub',
      contribution: { label: 'Fleet', to: '/plugins/operator-hub/fleet', section: 'Fleet', view: 'operator' },
    };
    const gated = {
      pluginId: 'operator-hub',
      contribution: {
        label: 'Gated',
        to: '/plugins/operator-hub/gated',
        section: 'Fleet',
        view: 'operator',
        requiredPermission: { resource: 'fleet', action: 'read' },
      },
    };
    expect(titles(buildPluginSections([fleet, gated], denyAll, false, 'operator'))).toEqual([]);
    expect(titles(buildPluginSections([fleet, gated], canFleetRead, true, 'operator'))).toEqual([]);
  });

  describe('ranking', () => {
    const entry = (label: string, section: string, extra: { rank?: number; sectionRank?: number } = {}) => ({
      pluginId: 'p',
      contribution: { label, to: `/${label}`, section, ...extra },
    });
    const render = (entries: ReturnType<typeof entry>[]) =>
      buildPluginSections(entries, denyAll, false, 'tenant').map((section) => ({
        title: section.title,
        items: section.items.map((item) => item.title),
      }));

    it('keeps plugin order when no entry has a rank', () => {
      expect(render([entry('b', 'Z'), entry('a', 'A'), entry('c', 'Z')])).toEqual([
        { title: 'Z', items: ['b', 'c'] },
        { title: 'A', items: ['a'] },
      ]);
    });

    it('orders the items of a section by rank, lowest first, across plugins', () => {
      expect(render([entry('c', 'S', { rank: 30 }), entry('a', 'S', { rank: 10 }), entry('b', 'S', { rank: 20 })])).toEqual([
        { title: 'S', items: ['a', 'b', 'c'] },
      ]);
    });

    it('puts unranked items after the ranked ones, in plugin order', () => {
      expect(render([entry('x', 'S'), entry('b', 'S', { rank: 2 }), entry('y', 'S'), entry('a', 'S', { rank: 1 })])).toEqual([
        { title: 'S', items: ['a', 'b', 'x', 'y'] },
      ]);
    });

    it('keeps plugin order between items of equal rank', () => {
      expect(render([entry('first', 'S', { rank: 1 }), entry('second', 'S', { rank: 1 })])).toEqual([
        { title: 'S', items: ['first', 'second'] },
      ]);
    });

    it('orders sections by the lowest sectionRank of their items', () => {
      expect(
        render([
          entry('a', 'Late', { sectionRank: 50 }),
          entry('b', 'Early', { sectionRank: 20 }),
          entry('c', 'Late', { sectionRank: 10 }),
        ]),
      ).toEqual([
        { title: 'Late', items: ['a', 'c'] },
        { title: 'Early', items: ['b'] },
      ]);
    });

    it('puts sections without a sectionRank after the ranked ones, in plugin order', () => {
      expect(render([entry('a', 'Plain'), entry('b', 'Other'), entry('c', 'Ranked', { sectionRank: 5 })])).toEqual([
        { title: 'Ranked', items: ['c'] },
        { title: 'Plain', items: ['a'] },
        { title: 'Other', items: ['b'] },
      ]);
    });

    it('matches sections by title regardless of case when ranking', () => {
      expect(render([entry('a', 'ops', { sectionRank: 2 }), entry('b', 'Ops', { rank: 1 }), entry('c', 'Zed', { sectionRank: 1 })])).toEqual([
        { title: 'Zed', items: ['c'] },
        { title: 'ops', items: ['b', 'a'] },
      ]);
    });
  });
});

describe('resolvePluginNav', () => {
  const gatedFleet = {
    pluginId: 'operator-hub',
    contribution: {
      label: 'Fleet',
      to: '/plugins/operator-hub/fleet',
      section: 'Fleet',
      view: 'operator',
      requiredPermission: { resource: 'fleet', action: 'read' },
    },
  };
  const openFleet = {
    pluginId: 'operator-hub',
    contribution: { label: 'Users', to: '/plugins/operator-hub/users', section: 'Fleet', view: 'operator' },
  };

  it('offers no operator view when the only operator item is hidden by permission', () => {
    const nav = resolvePluginNav([docs, gatedFleet], denyAll, false, true);
    expect(nav.available).toBe(false);
    expect(titles(nav.operatorSections)).toEqual([]);
  });

  it('offers the operator view when one operator item is visible', () => {
    const nav = resolvePluginNav([gatedFleet, openFleet], canFleetRead, false, true);
    expect(nav.available).toBe(true);
    expect(titles(nav.operatorSections)).toEqual([
      {
        title: 'Fleet',
        items: [
          { title: 'Fleet', url: '/plugins/operator-hub/fleet' },
          { title: 'Users', url: '/plugins/operator-hub/users' },
        ],
      },
    ]);
  });

  it('offers no operator view to a member who is outside the operator audience', () => {
    const nav = resolvePluginNav([openFleet], denyAll, false, false);
    expect(nav.available).toBe(false);
  });

  it('offers the operator view to a staff viewer who is not an instance operator', () => {
    const { isOperatorAudience } = viewerAudienceFacts({
      isInstanceOperator: false,
      isOperatorAudience: true,
      isStaff: true,
    });
    const nav = resolvePluginNav([gatedFleet, openFleet], canFleetRead, false, isOperatorAudience);
    expect(nav.available).toBe(true);
  });

  it('offers no operator view to a staff viewer who holds no key of a gated operator item', () => {
    const nav = resolvePluginNav([gatedFleet, openFleet], denyAll, false, true);
    expect(nav.available).toBe(false);
    expect(titles(nav.operatorSections)).toEqual([]);
  });

  it('reports the operator view unavailable while permissions are loading', () => {
    const nav = resolvePluginNav([gatedFleet], denyAll, true, true);
    expect(nav.available).toBe(false);
  });
});
