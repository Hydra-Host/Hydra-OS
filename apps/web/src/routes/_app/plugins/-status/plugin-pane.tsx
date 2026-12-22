import type {
  AttentionItem,
  AttentionKind,
  AttentionLevel,
  PluginContractBinding,
  PluginDetail,
  PluginStatusRow,
} from '@repo/api-client';
import { Alert, AlertDescription, AlertTitle } from '@repo/ui/components/alert';
import { Badge } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import { DetailSection, SummaryRow } from '@repo/ui/components/detail-section';
import { Label } from '@repo/ui/components/label';
import { Switch } from '@repo/ui/components/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@repo/ui/components/tabs';
import { Link } from '@tanstack/react-router';
import { AppWindow, ArrowLeft, Link2, Settings, ShieldCheck } from 'lucide-react';
import { type ComponentProps, type ReactNode, useId } from 'react';

import type { PluginRegistry } from '~/plugin-host/registry';

import { BindingEditor } from './binding-editor';
import { DetailSettings } from './detail-settings';
import { awaitsRestart, EditMarks, pendingMark, settledValue } from './edit-marks';
import { HistoryTab } from './history-tab';
import { PaneGrants } from './pane-grants';
import { SettingsEditor } from './settings-editor';
import { SpokePartsNote } from './spoke-parts-note';
import { usePluginManagement } from './use-plugin-management';

/** Set only on a hub that takes plugin config edits. */
export interface PaneManagement {
  /** Opens the dialog with the pending changes. */
  onShowPending: () => void;
  /** Every contract binding row of the hub, for the provider selects. */
  bindings: PluginContractBinding[];
}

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
  management?: PaneManagement;
}

interface TabFacts {
  pluginId: string;
  detail: PluginDetail;
  frontend: PluginFrontendFacts;
  onSelect: (pluginId: string) => void;
  management?: PaneManagement;
}

interface PaneTab {
  id: string;
  label: string;
  /** The tab shows only on a hub that takes plugin config edits. */
  managedOnly?: boolean;
  render(facts: TabFacts): ReactNode;
}

interface LevelAlert {
  variant: NonNullable<ComponentProps<typeof Alert>['variant']>;
  title: string;
  role: 'alert' | 'status';
}

const LEVEL_ALERT: Record<AttentionLevel, LevelAlert> = {
  error: { variant: 'destructive', title: 'Error', role: 'alert' },
  warning: { variant: 'warning', title: 'Warning', role: 'status' },
  note: { variant: 'default', title: 'Note', role: 'status' },
};

// the message of an item of these kinds already holds the reason of the state
const KINDS_WITH_REASON: ReadonlySet<AttentionKind> = new Set(['not-configured', 'load-failed']);

function list(values: string[]): string | null {
  return values.length === 0 ? null : values.join(', ');
}

function OverviewTab({ pluginId, detail, frontend, management }: TabFacts) {
  const { row } = detail;
  const settings = { pluginId, settings: detail.settings, ignored: row.ignoredSettings };
  return (
    <div className="space-y-4">
      <DetailSection icon={Settings} title="Settings">
        {management === undefined ? (
          <DetailSettings {...settings} />
        ) : (
          <SettingsEditor {...settings} packageName={row.package} />
        )}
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

function ContractsTab({ pluginId, detail, onSelect, management }: TabFacts) {
  const { contracts } = detail;
  return (
    <>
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
      {management !== undefined && <BindingEditor pluginId={pluginId} bindings={management.bindings} />}
    </>
  );
}

function GrantsTab({ pluginId, detail, management }: TabFacts) {
  return (
    <DetailSection icon={ShieldCheck} title="Grants">
      <PaneGrants pluginId={pluginId} grants={detail.grants} managed={management !== undefined} />
    </DetailSection>
  );
}

function EnableSwitch({ row }: { row: PluginStatusRow }) {
  const { state, editable, busy, edit, isLocked, pendingFor } = usePluginManagement();
  const id = useId();
  if (!editable) return null;
  const lock = isLocked('enabled', row.package);
  const pending = pendingFor(row.package).find((change) => change.area === 'enabled');
  const applied = state?.layer.plugins.find((entry) => entry.package === row.package)?.enabled;
  // a toggle then always changes the layer
  const settled = settledValue(pending, applied, row.enabled);

  return (
    <span className="flex items-center gap-2">
      <Label htmlFor={id} className="text-text-primary tracking-normal normal-case">
        Enabled <span className="sr-only">{row.id}</span>
      </Label>
      <Switch
        id={id}
        checked={typeof pending?.after === 'boolean' ? pending.after : settled}
        disabled={lock !== undefined || busy}
        onCheckedChange={(value) => void edit({ kind: 'enabled', package: row.package, value })}
      />
      <EditMarks
        pending={pendingMark(pending)}
        waitsForRestart={awaitsRestart(pending, applied, row.enabled)}
        lock={lock}
      />
    </span>
  );
}

const PANE_TABS: readonly PaneTab[] = [
  { id: 'overview', label: 'Overview', render: (facts) => <OverviewTab {...facts} /> },
  { id: 'contracts', label: 'Contracts', render: (facts) => <ContractsTab {...facts} /> },
  { id: 'grants', label: 'Grants', render: (facts) => <GrantsTab {...facts} /> },
  {
    id: 'history',
    label: 'History',
    managedOnly: true,
    render: ({ management }) => management && <HistoryTab onRollbackPrepared={management.onShowPending} />,
  },
];

// below this breakpoint the page shows one pane at a time: the list hides and the back button shows
export const SINGLE_PANE = { below: 'lg', list: 'hidden lg:block', back: 'lg:hidden' } as const;

/** One plugin of the status document. A new selection starts on the first tab. */
export function PluginPane({ pluginId, detail, frontend, attention, onSelect, management }: PaneProps) {
  const tabs = PANE_TABS.filter((tab) => !tab.managedOnly || management !== undefined);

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
              {detail.row.enabled ? 'Running' : 'Not running'}
            </Badge>
          )}
          {detail !== undefined && management !== undefined && <EnableSwitch row={detail.row} />}
        </div>
        {detail !== undefined && (
          <p className="text-text-muted text-sm">
            {[
              `${detail.row.package}@${detail.row.version}`,
              `installed in ${detail.row.installedIn === 'operator-root' ? 'operator root' : 'hub'}`,
              ...(attention.some((item) => KINDS_WITH_REASON.has(item.kind)) ? [] : [detail.why]),
            ].join(' · ')}
          </p>
        )}
        {detail !== undefined && management !== undefined && <SpokePartsNote row={detail.row} />}
      </header>

      {detail === undefined ? (
        <p className="text-text-muted text-sm">{`This hub has no plugin with the id ${pluginId}.`}</p>
      ) : (
        <>
          {attention.length > 0 && (
            <div className="space-y-2">
              {attention.map((item) => (
                <Alert
                  key={`${item.kind}:${item.message}`}
                  variant={LEVEL_ALERT[item.level].variant}
                  role={LEVEL_ALERT[item.level].role}
                >
                  <AlertTitle>{LEVEL_ALERT[item.level].title}</AlertTitle>
                  <AlertDescription>{item.message}</AlertDescription>
                </Alert>
              ))}
            </div>
          )}
          <Tabs key={pluginId} defaultValue={tabs[0]?.id}>
            <TabsList>
              {tabs.map((tab) => (
                <TabsTrigger key={tab.id} value={tab.id}>
                  {tab.label}
                </TabsTrigger>
              ))}
            </TabsList>
            {tabs.map((tab) => (
              <TabsContent key={tab.id} value={tab.id} className="pt-4">
                {tab.render({ pluginId, detail, frontend, onSelect, management })}
              </TabsContent>
            ))}
          </Tabs>
        </>
      )}
    </div>
  );
}
