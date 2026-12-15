import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { PageHeader } from '@repo/ui/components/page-header';
import { useDocumentTitle } from '@repo/ui/hooks/use-document-title';
import { navigatePreservingSearch } from '@repo/ui/utils';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { z } from 'zod';

import { useViewerAudienceFacts } from '~/hooks/use-viewer-audience-facts';
import { usePluginRegistry } from '~/plugin-host';

import { pluginFrontendFacts } from './-status/plugin-pane';
import { PluginStatusPanel } from './-status/status-panel';

const searchSchema = z.object({
  plugin: z.string().optional(),
});

export const Route = createFileRoute('/_app/plugins/')({
  validateSearch: searchSchema,
  component: PluginsIndex,
});

function PluginsIndex() {
  useDocumentTitle('Plugins');
  const registry = usePluginRegistry();
  const routes = [...registry.routes.values()];
  const { isOperatorAudience, isPending: isAudiencePending } = useViewerAudienceFacts();
  const { plugin } = Route.useSearch();
  const navigate = useNavigate();
  const selectPlugin = (pluginId: string | undefined) =>
    navigatePreservingSearch(navigate, { to: '/plugins', search: (prev) => ({ ...prev, plugin: pluginId }) });

  return (
    <div className="space-y-6">
      <PageHeader
        title="Plugins"
        description={
          isAudiencePending
            ? undefined
            : isOperatorAudience
              ? 'The plugins this hub runs, their contracts and their grants.'
              : 'Installed plugins that contribute a root page.'
        }
      />

      {isOperatorAudience && (
        <PluginStatusPanel
          selected={
            plugin === undefined ? undefined : { pluginId: plugin, frontend: pluginFrontendFacts(registry, plugin) }
          }
          onSelectPlugin={selectPlugin}
        />
      )}

      <Card>
        <CardHeader>
          <CardTitle>Plugin pages</CardTitle>
          <CardDescription>Installed plugins that contribute a root page.</CardDescription>
        </CardHeader>
        <CardContent>
          {routes.length === 0 ? (
            <p className="text-text-muted text-sm">
              No plugins with root routes are installed. Plugins that only contribute slot widgets or backend
              functionality appear elsewhere.
            </p>
          ) : (
            <ul className="grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-3">
              {routes.map(({ pluginId, route }) => (
                <li key={pluginId}>
                  <Link to="/plugins/$pluginId" params={{ pluginId }} className="block h-full no-underline">
                    <Card className="hover:bg-foreground/4 h-full gap-0 p-4">
                      <div className="text-text-muted mb-1 text-xs tracking-wider uppercase">plugin · {pluginId}</div>
                      <div className="mb-1 font-semibold">{route.label}</div>
                      {route.description && <div className="text-text-muted text-sm">{route.description}</div>}
                    </Card>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
