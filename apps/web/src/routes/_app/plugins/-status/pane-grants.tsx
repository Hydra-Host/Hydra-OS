import { CAPABILITY_KINDS, isCapabilityItem } from '@hydrahost/plugin-sdk';
import type { PluginDetail, PluginLayerChange, PluginManagementState } from '@repo/api-client';
import { Button } from '@repo/ui/components/button';
import { SummaryRow } from '@repo/ui/components/detail-section';
import { FormInput } from '@repo/ui/form/form-input';
import { FormSelect } from '@repo/ui/form/form-select';
import type { ReactNode } from 'react';
import { useForm } from 'react-hook-form';

import { EditMarks, pendingMark } from './edit-marks';
import { type PluginManagement, usePluginManagement } from './use-plugin-management';

type Grants = PluginDetail['grants'];

const GRANT_KINDS = CAPABILITY_KINDS.map((kind) => ({ label: kind, value: kind }));
const VALUE_FORM = 'A value has no space, comma or semicolon.';

function GrantRows({ grants, action }: { grants: Grants; action?: (item: string) => ReactNode }) {
  if (grants.granted.length === 0 && grants.missing.length === 0) {
    return <p className="text-text-muted py-1.5 text-sm">This plugin has no grants.</p>;
  }
  return (
    <div>
      {grants.granted.map(({ item, source }) => (
        <SummaryRow key={item} label={item}>
          {action === undefined ? (
            source
          ) : (
            <span className="flex flex-wrap items-center justify-end gap-2">
              {source}
              {action(item)}
            </span>
          )}
        </SummaryRow>
      ))}
      {grants.missing.length > 0 && <SummaryRow label="Not granted">{grants.missing.join(', ')}</SummaryRow>}
    </div>
  );
}

function AddGrant({ pluginId, management }: { pluginId: string; management: PluginManagement }) {
  const { control, handleSubmit, setError, reset } = useForm({ defaultValues: { kind: 'gate', value: '' } });

  const add = handleSubmit(async ({ kind, value }) => {
    const item = `${kind}:${value.trim()}`;
    if (value.trim() === '') {
      setError('value', { message: 'Enter a value.' });
      return;
    }
    if (!isCapabilityItem(item)) {
      setError('value', { message: VALUE_FORM });
      return;
    }
    const lock = management.isLocked('grant', pluginId, item);
    if (lock !== undefined) {
      setError('value', { message: `The environment variable ${lock} already grants this item.` });
      return;
    }
    if (await management.edit({ kind: 'grant', pluginId, item, granted: true })) reset({ kind, value: '' });
  });

  return (
    <form onSubmit={add} aria-label="Add a grant" className="space-y-3 pt-3">
      <div className="grid grid-cols-[10rem_minmax(0,1fr)] items-start gap-3">
        <FormSelect control={control} name="kind" label="Kind" options={GRANT_KINDS} disabled={management.busy} />
        <FormInput
          control={control}
          name="value"
          label="Value"
          description="No space, comma or semicolon."
          disabled={management.busy}
        />
      </div>
      <Button type="submit" size="sm" disabled={management.busy}>
        Add grant
      </Button>
    </form>
  );
}

function EditableGrants({
  pluginId,
  grants,
  state,
  management,
}: {
  pluginId: string;
  grants: Grants;
  state: PluginManagementState;
  management: PluginManagement;
}) {
  const pending = new Map(
    management
      .pendingFor(pluginId)
      .flatMap((change): [string, PluginLayerChange][] =>
        change.area === 'grant' && change.key !== undefined ? [[change.key, change]] : [],
      ),
  );
  const applied = state.layer.grants[pluginId] ?? [];
  // an item of the database layer shows before the hub runs it, and an item of a lower layer only is not listed
  const inDatabase = [...new Set([...applied, ...pending.keys()])].filter(
    (item) => pendingMark(pending.get(item)) !== 'removal',
  );
  const running = new Set(grants.granted.map(({ item }) => item));
  const shown: Grants = {
    granted: [
      ...grants.granted,
      ...inDatabase.filter((item) => !running.has(item)).map((item) => ({ item, source: 'database layer' })),
    ],
    missing: grants.missing.filter((item) => !inDatabase.includes(item)),
  };

  return (
    <>
      <GrantRows
        grants={shown}
        action={(item) => {
          const lock = management.isLocked('grant', pluginId, item);
          return (
            <>
              <EditMarks pending={pendingMark(pending.get(item))} lock={lock} />
              {lock === undefined && inDatabase.includes(item) && (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Remove ${item}`}
                  disabled={management.busy}
                  onClick={() => void management.edit({ kind: 'grant', pluginId, item, granted: false })}
                >
                  Remove
                </Button>
              )}
            </>
          );
        }}
      />
      <AddGrant pluginId={pluginId} management={management} />
    </>
  );
}

function ManagedGrants({ pluginId, grants }: { pluginId: string; grants: Grants }) {
  const management = usePluginManagement();
  const { state } = management;
  if (!management.editable || state === undefined || !state.canWriteGrants) return <GrantRows grants={grants} />;
  return <EditableGrants pluginId={pluginId} grants={grants} state={state} management={management} />;
}

/** The grants of one plugin. On a hub that takes edits, a caller with the grants permission adds and removes items. */
export function PaneGrants({ pluginId, grants, managed }: { pluginId: string; grants: Grants; managed: boolean }) {
  return managed ? <ManagedGrants pluginId={pluginId} grants={grants} /> : <GrantRows grants={grants} />;
}
