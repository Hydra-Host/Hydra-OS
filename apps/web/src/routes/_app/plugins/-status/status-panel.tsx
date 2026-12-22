import { attentionItems, pluginDetail } from '@repo/api-client';
import { Alert, AlertDescription, AlertTitle } from '@repo/ui/components/alert';
import { Skeleton } from '@repo/ui/components/skeleton';
import { SplitPane } from '@repo/ui/components/split-pane';
import { cn } from '@repo/ui/utils';
import { useState } from 'react';

import { tsr } from '~/lib/api';

import { ChangeSetBar } from './change-set-bar';
import { InstanceOverview } from './instance-overview';
import { ManagementBanners } from './management-banners';
import { PluginList } from './plugin-list';
import { type PluginFrontendFacts, PluginPane, SINGLE_PANE } from './plugin-pane';
import { isManaged, PLUGIN_STATUS_KEY, PluginManagementProvider } from './use-plugin-management';

interface PanelProps {
  /** The plugin of the `plugin` search parameter, with its facts from the web plugin registry. */
  selected?: { pluginId: string; frontend: PluginFrontendFacts };
  /** Undefined clears the selection. */
  onSelectPlugin: (pluginId: string | undefined) => void;
}

/** What the hub loaded at boot. The route answers only the instance operator and staff. */
export function PluginStatusPanel({ selected, onSelectPlugin }: PanelProps) {
  const { data, isPending, isError } = tsr.getPluginStatus.useQuery({ queryKey: PLUGIN_STATUS_KEY });
  const [pendingOpen, setPendingOpen] = useState(false);

  if (isPending) return <Skeleton className="h-64 w-full" data-testid="plugin-status-loading" />;
  if (isError || data.status !== 200) {
    return (
      <Alert variant="destructive">
        <AlertTitle>Plugin status is not available</AlertTitle>
        <AlertDescription>The hub did not return its plugin status. Reload the page to try again.</AlertDescription>
      </Alert>
    );
  }
  const status = data.body;
  const attention = attentionItems(status);
  const managed = isManaged(status.management);

  const panes = (
    <SplitPane
      stackBelow={SINGLE_PANE.below}
      defaultPrimaryWidth={300}
      minPrimaryWidth={220}
      maxPrimaryWidth={480}
      handleLabel="Resize the plugin list"
      primary={
        // below lg one pane shows at a time: a selected plugin hides the list
        <div className={cn(selected !== undefined && SINGLE_PANE.list)}>
          <PluginList
            rows={status.plugins}
            layers={status.configLayers}
            attention={attention}
            selectedId={selected?.pluginId}
            onSelect={onSelectPlugin}
          />
        </div>
      }
      secondary={
        selected === undefined ? (
          <InstanceOverview status={status} attention={attention} onOpenPlugin={onSelectPlugin} />
        ) : (
          <PluginPane
            pluginId={selected.pluginId}
            detail={pluginDetail(status, selected.pluginId)}
            frontend={selected.frontend}
            attention={attention.filter((item) => item.pluginId === selected.pluginId)}
            onSelect={onSelectPlugin}
            management={managed ? { onShowPending: () => setPendingOpen(true), bindings: status.bindings } : undefined}
          />
        )
      }
    />
  );
  // with management off the hub takes no edit, so the page asks for no management state and shows none
  if (!managed) return panes;

  return (
    <PluginManagementProvider>
      <div className="space-y-4">
        <ManagementBanners />
        <ChangeSetBar open={pendingOpen} onOpenChange={setPendingOpen} rows={status.plugins} />
        {panes}
      </div>
    </PluginManagementProvider>
  );
}
