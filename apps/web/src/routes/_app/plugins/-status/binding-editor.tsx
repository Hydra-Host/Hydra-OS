import type { PluginContractBinding, PluginManagementState } from '@repo/api-client';
import { DetailSection } from '@repo/ui/components/detail-section';
import { FormSelect } from '@repo/ui/form/form-select';
import { Link2 } from 'lucide-react';
import { useForm } from 'react-hook-form';

import { awaitsRestart, EditMarks, pendingMark, settledValue } from './edit-marks';
import { type PluginManagement, usePluginManagement } from './use-plugin-management';

// the hub refuses a keyed bind edit on a contract that the layer binds with no key
function holdsPlainBinding(state: PluginManagementState, contract: string): boolean {
  const pending = state.pending?.changes.find(
    (change) => change.area === 'bind' && change.subject === contract && change.key === undefined,
  );
  if (pending !== undefined) return pending.after !== undefined;
  return typeof state.layer.bind[contract] === 'string';
}

function layerProvider(state: PluginManagementState, contract: string, key: string | undefined): string | undefined {
  const bound = state.layer.bind[contract];
  if (typeof bound === 'string') return key === undefined ? bound : undefined;
  return key === undefined ? undefined : bound?.[key];
}

function ProviderSelect({
  row,
  state,
  management,
}: {
  row: PluginContractBinding;
  state: PluginManagementState;
  management: PluginManagement;
}) {
  const { contract, key } = row;
  const pending = management.pendingFor(contract).find((change) => change.area === 'bind' && change.key === key);
  const running = row.provider ?? '';
  const applied = layerProvider(state, contract, key);
  // a pick of the booted provider is then a real change
  const settled = settledValue(pending, applied, running);
  const provider = typeof pending?.after === 'string' ? pending.after : settled;
  const { control, reset } = useForm({ values: { provider } });

  const lock = management.isLocked('bind', contract, key);
  const blocked = key !== undefined && holdsPlainBinding(state, contract);
  const subject = key === undefined ? contract : `${contract} (${key})`;

  return (
    <div className="space-y-1 py-2">
      <FormSelect
        control={control}
        name="provider"
        label={`Provider of ${subject}`}
        placeholder="No provider"
        options={row.candidates.map((candidate) => ({ label: candidate, value: candidate }))}
        description={
          blocked
            ? 'The database layer binds this contract with no key, so a provider for one key cannot be set.'
            : undefined
        }
        disabled={lock !== undefined || blocked || management.busy}
        onValueChange={(plugin) => {
          if (plugin === provider) return;
          void management.edit({ kind: 'bind', contract, ...(key === undefined ? {} : { key }), plugin });
          // the select shows what the hub holds, so a refused edit leaves no choice behind
          reset({ provider });
        }}
      />
      <div className="flex items-center gap-2">
        <EditMarks
          pending={pendingMark(pending)}
          waitsForRestart={awaitsRestart(pending, applied, running)}
          lock={lock}
        />
      </div>
    </div>
  );
}

/** A provider select per contract that the plugin provides. Nothing without the write permission. */
export function BindingEditor({ pluginId, bindings }: { pluginId: string; bindings: PluginContractBinding[] }) {
  const management = usePluginManagement();
  const { state } = management;
  // every candidate of a `many` contract holds it, so it has no provider to pick
  const rows = bindings.filter((row) => row.cardinality !== 'many' && row.candidates.includes(pluginId));
  if (!management.editable || state === undefined || rows.length === 0) return null;

  return (
    <div className="pt-4">
      <DetailSection icon={Link2} title="Providers">
        {rows.map((row) => (
          <ProviderSelect key={`${row.contract}:${row.key ?? ''}`} row={row} state={state} management={management} />
        ))}
      </DetailSection>
    </div>
  );
}
