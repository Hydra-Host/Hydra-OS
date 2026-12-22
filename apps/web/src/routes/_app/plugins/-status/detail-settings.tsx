import type { PluginSettingsDocument, PluginSettingsField } from '@repo/api-client';
import { Alert, AlertDescription, AlertTitle } from '@repo/ui/components/alert';
import { Badge } from '@repo/ui/components/badge';
import { SummaryRow } from '@repo/ui/components/detail-section';
import { Skeleton } from '@repo/ui/components/skeleton';
import type { ReactNode } from 'react';

import { tsr } from '~/lib/api';

interface SettingSource {
  key: string;
  source: string;
}

export function valueText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function fieldText(field: PluginSettingsField): string {
  if (field.secret) return field.set ? 'Secret, set' : 'Secret, not set';
  if (!field.set) return 'Not set';
  return valueText(field.value);
}

/** Renders the settings, which come in the order of the settings schema, in place of the read-only rows. */
type SettingListSlot = (fields: PluginSettingsField[]) => ReactNode;

/** Sorts the settings that need a value first. The sort is stable, so the others keep the order of the settings schema. */
export function byNeedsValue(a: PluginSettingsField, b: PluginSettingsField): number {
  const rank = (field: PluginSettingsField) => (field.required && !field.set ? 0 : 1);
  return rank(a) - rank(b);
}

export function SettingBadges({ field }: { field: PluginSettingsField }) {
  return (
    <>
      {field.required && (
        <Badge variant="warning" size="sm">
          Required
        </Badge>
      )}
      <Badge variant="outline" size="sm">
        {field.source ?? 'default'}
      </Badge>
    </>
  );
}

export function SettingRow({ field }: { field: PluginSettingsField }) {
  const envNames = field.secret ? (field.envNames ?? []) : [];
  return (
    <dl className="border-border-dim grid grid-cols-[minmax(0,1fr)_minmax(0,auto)] gap-x-4 border-b py-3 last:border-b-0">
      <dt className="col-start-1 font-mono text-sm font-medium break-all">{field.key}</dt>
      <dd className="col-start-2 row-span-2 row-start-1 flex flex-wrap items-center justify-end gap-2 text-sm font-medium">
        <span className="break-all">{fieldText(field)}</span>
        {field.credentialsRemoved === true && (
          <span className="text-text-muted text-xs font-normal">Credentials in this value are hidden</span>
        )}
        {envNames.length > 0 && (
          <span className="text-text-muted text-xs font-normal break-all">{`Set through ${envNames.join(' or ')}`}</span>
        )}
        <SettingBadges field={field} />
      </dd>
      {field.description !== undefined && <dd className="text-text-muted col-start-1 text-xs">{field.description}</dd>}
    </dl>
  );
}

function SettingsList({ document, list }: { document: PluginSettingsDocument; list?: SettingListSlot }) {
  const { ignoredSettings } = document;
  const fields = [...document.fields].sort(byNeedsValue);
  return (
    <div>
      {fields.length === 0 && <p className="text-text-muted py-1.5 text-sm">This plugin has no settings to show.</p>}
      {list === undefined ? (
        <div>
          {fields.map((field) => (
            <SettingRow key={field.key} field={field} />
          ))}
        </div>
      ) : (
        document.fields.length > 0 && list(document.fields)
      )}
      {ignoredSettings.length > 0 && (
        <p className="text-status-warning py-1.5 text-sm">{`Not read by the plugin: ${ignoredSettings.join(', ')}`}</p>
      )}
    </div>
  );
}

function SettingSources({
  settings,
  ignored,
  empty = 'No settings.',
}: {
  settings: SettingSource[];
  ignored: string[];
  empty?: string;
}) {
  if (settings.length === 0 && ignored.length === 0) return <p className="text-text-muted py-1.5 text-sm">{empty}</p>;

  return (
    <div>
      {settings.map(({ key, source }) => (
        <SummaryRow key={key} label={key}>
          {source}
        </SummaryRow>
      ))}
      {ignored.length > 0 && <SummaryRow label="Not read by the plugin">{ignored.join(', ')}</SummaryRow>}
    </div>
  );
}

/** The settings of one plugin, read-only unless `list` is set. With no answer of the hub, the status sources show. */
export function DetailSettings({
  pluginId,
  settings,
  ignored,
  list,
}: {
  pluginId: string;
  settings: SettingSource[];
  ignored: string[];
  list?: SettingListSlot;
}) {
  const { data, isPending, isError } = tsr.getPluginSettings.useQuery({
    queryKey: ['plugins', 'settings', pluginId],
    queryData: { params: { pluginId } },
  });

  if (isPending) return <Skeleton className="h-16 w-full" data-testid="plugin-settings-loading" />;
  if (isError || data.status !== 200) {
    return (
      <div className="space-y-2">
        <Alert variant="destructive">
          <AlertTitle>Setting values are not available</AlertTitle>
          <AlertDescription>
            The hub did not return the settings of this plugin. Reload the page to try again.
          </AlertDescription>
        </Alert>
        <SettingSources settings={settings} ignored={ignored} />
      </div>
    );
  }
  // a plugin that did not load has no schema, so the document has no fields: the configured keys still show
  if (!data.body.hasSchema) {
    const unread = [...new Set([...ignored, ...data.body.ignoredSettings])];
    return <SettingSources settings={settings} ignored={unread} empty="This plugin has no settings." />;
  }
  return <SettingsList document={data.body} list={list} />;
}
