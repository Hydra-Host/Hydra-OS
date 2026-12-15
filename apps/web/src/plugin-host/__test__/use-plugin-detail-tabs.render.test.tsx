// A plugin tab that asks whether it applies is listed only for the entities it says yes to.
import { ENTITY_DETAIL_TAB_APPLIES_QUERY_KEY, type EntityDetailTabsContribution } from '@hydrahost/plugin-sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PluginRegistry } from '../registry';

const registry: PluginRegistry = { slots: new Map(), routes: new Map(), publicRoutes: [] };

vi.mock('../plugin-registry-provider', () => ({ usePluginRegistry: () => registry }));
vi.mock('~/hooks/use-permissions', () => ({ usePermissions: () => ({ can: () => true, isLoading: false }) }));
vi.mock('~/hooks/use-active-organization-id', () => ({ useActiveOrganizationId: () => 'org-1' }));

const { usePluginDetailTabs } = await import('../use-plugin-detail-tabs');

function register(applies?: EntityDetailTabsContribution['applies']) {
  registry.slots.set('entity-detail-tabs', [
    {
      pluginId: 'zone-init',
      contribution: { entity: 'zone', segment: 'init', label: 'Zone Init', component: () => null, applies },
    },
    { pluginId: 'notes', contribution: { entity: 'zone', segment: 'notes', label: 'Notes', component: () => null } },
  ]);
}

function tabsFor(zoneId: string) {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(() => usePluginDetailTabs('zone', zoneId).map((tab) => tab.name), { wrapper });
  const appliesKey = [ENTITY_DETAIL_TAB_APPLIES_QUERY_KEY, 'zone-init', 'init', zoneId, 'org-1'];
  return { ...hook, answerStatus: () => client.getQueryCache().find({ queryKey: appliesKey })?.state.status };
}

afterEach(() => registry.slots.clear());

describe('usePluginDetailTabs', () => {
  it('lists a tab without a question at once and a tab with one only after it answers yes', async () => {
    const applies = vi.fn(async ({ entityId }: { entityId: string }) => entityId === 'empty-zone');
    register(applies);

    const { result } = tabsFor('empty-zone');

    expect(result.current).toEqual(['Notes']);
    await waitFor(() => expect(result.current).toEqual(['Zone Init', 'Notes']));
    expect(applies).toHaveBeenCalledWith(expect.objectContaining({ entityId: 'empty-zone', organizationId: 'org-1' }));
  });

  it('keeps the tab out for an entity it says no to, and when the question fails', async () => {
    const applies = vi.fn(async () => false);
    register(applies);
    const no = tabsFor('built-zone');
    await waitFor(() => expect(no.answerStatus()).toBe('success'));
    expect(applies).toHaveBeenCalled();
    expect(no.result.current).toEqual(['Notes']);

    const failing = vi.fn(async () => {
      throw new Error('hub unreachable');
    });
    register(failing);
    const failed = tabsFor('any-zone');
    await waitFor(() => expect(failed.answerStatus()).toBe('error'));
    expect(failed.result.current).toEqual(['Notes']);
  });
});
