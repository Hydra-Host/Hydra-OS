import type { AttentionItem, PluginDetail } from '@repo/api-client';
import { Badge } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import { DetailSection, SummaryRow } from '@repo/ui/components/detail-section';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@repo/ui/components/tabs';
import { Link } from '@tanstack/react-router';
import { AppWindow, ArrowLeft, Info, Link2, Settings, ShieldCheck } from 'lucide-react';
import type { ReactNode } from 'react';

import type { PluginRegistry } from '~/plugin-host/registry';

import { LEVEL_BADGE } from './attention';
import { DetailSettings } from './detail-settings';

export interface PluginFrontendFacts {
  rootPage?: { label: string; audience: string };
  slotIds: string[];
}

export function pluginFrontendFacts(registry: PluginRegistry, pluginId: string): PluginFrontendFacts {
  const entry = registry.routes.get(pluginId);
  const slotIds = [...registry.slots]
    .filter(([, entries]) => entries.some((slot) => slot.pluginId === pluginId))
    .map(([slotId]) => slotId)
    .sort();
  return { rootPage: entry && { label: entry.route.label, audience: entry.audience }, slotIds };
}

interface PaneProps {
  pluginId: string;
  detail: PluginDetail | undefined;
  frontend: PluginFrontendFacts;
  attention: AttentionItem[];
  onSelect: (pluginId: string | undefined) => void;
}

interface TabFacts {
  pluginId: string;
  detail: PluginDetail;
  frontend: PluginFrontendFacts;
  onSelect: (pluginId: string) => void;
}

interface PaneTab {
  id: string;
  label: string;
  render(facts: TabFacts): ReactNode;
}

function list(values: string[]): string | null {
  return values.length === 0 ? null : values.join(', ');
}

function OverviewTab({ pluginId, detail, frontend }: TabFacts) {
  const { row } = detail;
  return (
    <div className="space-y-4">
      <DetailSection icon={Info} title="State">
        <SummaryRow label="Reason">{detail.why}</SummaryRow>
        <SummaryRow label="Installed in">{row.installedIn === 'operator-root' ? 'operator root' : 'hub'}</SummaryRow>
      </DetailSection>
      <DetailSection icon={Settings} title="Settings">
        <DetailSettings settings={detail.settings} ignored={row.ignoredSettings} />
      </DetailSection>
      <DetailSection icon={AppWindow} title="Frontend">
        <SummaryRow label="Root page">
          {frontend.rootPage && (
            <Link to="/plugins/$pluginId" params={{ pluginId }} className="underline">
              {`${frontend.rootPage.label} (${frontend.rootPage.audience})`}
            </Link>
          )}
        </SummaryRow>
        <SummaryRow label="Slots">{list(frontend.slotIds)}</SummaryRow>
      </DetailSection>
    </div>
  );
}

function ContractsTab({ detail, onSelect }: TabFacts) {
  const { contracts } = detail;
  return (
    <DetailSection icon={Link2} title="Contracts">
      <SummaryRow label="Defines">{list(contracts.defines)}</SummaryRow>
      <SummaryRow label="Provides">{list(contracts.provides)}</SummaryRow>
      <SummaryRow label="Holds">{list(contracts.holds)}</SummaryRow>
      <SummaryRow label="Provides and does not hold">
        {contracts.candidateOnly.length > 0 && (
          <ul className="space-y-1">
            {contracts.candidateOnly.map(({ contract, holder }) => (
              <li key={contract}>
                {`${contract}, held by `}
                <Button variant="link" size="sm" className="h-auto p-0" onClick={() => onSelect(holder)}>
                  {holder}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </SummaryRow>
    </DetailSection>
  );
}

function GrantsTab({ detail }: TabFacts) {
  const { grants } = detail;
  return (
    <DetailSection icon={ShieldCheck} title="Grants">
      {grants.granted.length === 0 && grants.missing.length === 0 ? (
        <p className="text-text-muted py-1.5 text-sm">No capability.</p>
      ) : (
        <div>
          {grants.granted.map(({ item, source }) => (
            <SummaryRow key={item} label={item}>
              {source}
            </SummaryRow>
          ))}
          {grants.missing.length > 0 && <SummaryRow label="Not granted">{grants.missing.join(', ')}</SummaryRow>}
        </div>
      )}
    </DetailSection>
  );
}

const PANE_TABS: readonly PaneTab[] = [
  { id: 'overview', label: 'Overview', render: (facts) => <OverviewTab {...facts} /> },
  { id: 'contracts', label: 'Contracts', render: (facts) => <ContractsTab {...facts} /> },
  { id: 'grants', label: 'Grants', render: (facts) => <GrantsTab {...facts} /> },
];

// below this breakpoint the page shows one pane at a time: the list hides and the back button shows
export const SINGLE_PANE = { below: 'lg', list: 'hidden lg:block', back: 'lg:hidden' } as const;

/** One plugin of the status document. A new selection starts on the first tab. */
export function PluginPane({ pluginId, detail, frontend, attention, onSelect }: PaneProps) {
  return (
    <div className="space-y-4">
      <header className="space-y-1">
        <Button variant="ghost" size="sm" className={SINGLE_PANE.back} onClick={() => onSelect(undefined)}>
          <ArrowLeft className="size-4" />
          All plugins
        </Button>
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-xl font-semibold">{pluginId}</h2>
          {detail !== undefined && (
            <Badge variant={detail.row.enabled ? 'success' : 'outline'}>
              {detail.row.enabled ? 'Enabled' : 'Disabled'}
            </Badge>
          )}
        </div>
        {detail !== undefined && (
          <p className="text-text-muted text-sm">{`${detail.row.package}@${detail.row.version} · ${detail.why}`}</p>
        )}
      </header>

      {detail === undefined ? (
        <p className="text-text-muted text-sm">{`This hub has no plugin with the id ${pluginId}.`}</p>
      ) : (
        <>
          {attention.length > 0 && (
            <ul className="border-border space-y-2 rounded-lg border p-3">
              {attention.map((item) => (
                <li key={`${item.kind}:${item.message}`} className="flex items-start gap-2 text-sm">
                  <Badge variant={LEVEL_BADGE[item.level]}>{item.level}</Badge>
                  <span>{item.message}</span>
                </li>
              ))}
            </ul>
          )}
          <Tabs key={pluginId} defaultValue={PANE_TABS[0]?.id}>
            <TabsList>
              {PANE_TABS.map((tab) => (
                <TabsTrigger key={tab.id} value={tab.id}>
                  {tab.label}
                </TabsTrigger>
              ))}
            </TabsList>
            {PANE_TABS.map((tab) => (
              <TabsContent key={tab.id} value={tab.id} className="pt-4">
                {tab.render({ pluginId, detail, frontend, onSelect })}
              </TabsContent>
            ))}
          </Tabs>
        </>
      )}
    </div>
  );
}
