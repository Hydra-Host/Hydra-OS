import type { AttentionItem, PluginStatus } from '@repo/api-client';
import { grantRowsWithItems, statusSummary } from '@repo/api-client';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@repo/ui/components/tabs';
import type { ReactNode } from 'react';

import { AttentionList } from './attention';
import { ContractsTab } from './contracts-tab';
import { GrantsTab } from './grants-tab';
import { SummaryTiles } from './summary';

interface OverviewTab {
  id: string;
  label: string;
  render(status: PluginStatus): ReactNode;
}

const OVERVIEW_TABS: readonly OverviewTab[] = [
  {
    id: 'contracts',
    label: 'Contracts',
    render: (status) => <ContractsTab bindings={status.bindings} layers={status.configLayers} />,
  },
  {
    id: 'grants',
    label: 'Grants',
    render: (status) => <GrantsTab grants={grantRowsWithItems(status.grants)} layers={status.configLayers} />,
  },
];

/** What the hub loaded at boot, across every plugin. */
export function InstanceOverview({
  status,
  attention,
  onOpenPlugin,
}: {
  status: PluginStatus;
  attention: AttentionItem[];
  onOpenPlugin: (pluginId: string) => void;
}) {
  return (
    <div className="space-y-6">
      <SummaryTiles summary={statusSummary(status)} layers={status.configLayers} />
      <AttentionList items={attention} onOpen={onOpenPlugin} />
      <Tabs defaultValue={OVERVIEW_TABS[0]?.id}>
        <TabsList>
          {OVERVIEW_TABS.map((tab) => (
            <TabsTrigger key={tab.id} value={tab.id}>
              {tab.label}
            </TabsTrigger>
          ))}
        </TabsList>
        {OVERVIEW_TABS.map((tab) => (
          <TabsContent key={tab.id} value={tab.id} className="pt-4">
            {tab.render(status)}
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}
