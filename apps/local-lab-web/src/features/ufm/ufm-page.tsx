import { SectionHeading, SvcBtn } from '@/components/console';
import type { AddUfmFaultBody, UfmCreateConflict, UfmFault, UfmPartition, UfmRequest, UfmSimState } from '@/contract';
import { ErrorBanner, errText } from '@/features/datastore/shared/error-banner';
import { HubTable, NoRows } from '@/features/hub/hub-shell';
import { tsr } from '@/lib/api';
import { bodyError, thrownBodyError } from '@/lib/errors';
import { useToast } from '@/lib/toast';
import { usePoll } from '@/lib/use-poll';

/** Presets rather than free-form inputs: each one shows a distinct retry path of the plugin. */
export const FAULT_PRESETS: readonly { label: string; title: string; body: AddUfmFaultBody }[] = [
  {
    label: 'writes: 503 ×3',
    title: 'The next three writes answer 503, so the bridge retries the apply or release',
    body: { scope: 'writes', status: 503, times: 3 },
  },
  {
    label: 'reads: 500 ×2',
    title: 'The next two reads answer 500, so the verify read after a write retries',
    body: { scope: 'reads', status: 500, times: 2 },
  },
  {
    label: 'all: +2 s latency',
    title: 'Every request waits two seconds until the faults are cleared',
    body: { scope: 'all', latencyMs: 2_000 },
  },
];

function PartitionsTable({ partitions }: { partitions: UfmPartition[] }) {
  return (
    <HubTable columns={['P_Key', 'GUID', 'membership', 'index0']}>
      {partitions.length === 0 && <NoRows span={4}>no partitions — provision a node in the InfiniBand zone</NoRows>}
      {partitions.flatMap((partition) =>
        partition.members.length === 0
          ? [
              <tr key={partition.pkey} data-testid="ufm-partition-row">
                <td className="px-2 py-1">{partition.pkey}</td>
                <td className="text-text-dim px-2 py-1" colSpan={3}>
                  no members
                </td>
              </tr>,
            ]
          : partition.members.map((member, index) => (
              <tr key={`${partition.pkey}:${member.guid}`} data-testid="ufm-partition-row">
                <td className="px-2 py-1">{index === 0 ? partition.pkey : ''}</td>
                <td className="px-2 py-1">{member.guid}</td>
                <td className="px-2 py-1">{member.membership}</td>
                <td className="px-2 py-1">{member.index0 ? 'yes' : 'no'}</td>
              </tr>
            )),
      )}
    </HubTable>
  );
}

function faultText(fault: UfmFault): string {
  const effect = [
    fault.status === null ? null : `HTTP ${fault.status}`,
    fault.latencyMs === null ? null : `+${fault.latencyMs} ms`,
  ]
    .filter((part) => part !== null)
    .join(', ');
  return `${fault.scope}: ${effect}${fault.remaining === null ? '' : ` (${fault.remaining} left)`}`;
}

function RequestLog({ requests }: { requests: UfmRequest[] }) {
  return (
    <HubTable columns={['time', 'request', 'status', 'ms']}>
      {requests.length === 0 && <NoRows span={4}>no UFM requests yet</NoRows>}
      {requests.slice(0, 50).map((request, index) => (
        <tr key={`${request.at}:${index}`} data-testid="ufm-request-row">
          <td className="text-text-dim px-2 py-1">{request.at.slice(11, 19)}</td>
          <td className="px-2 py-1">
            {request.method} {request.path}
          </td>
          <td className={`px-2 py-1 ${request.status >= 400 ? 'text-status-offline' : ''}`}>
            {request.status}
            {request.faultId === null ? '' : ' (fault)'}
          </td>
          <td className="px-2 py-1">{request.durationMs}</td>
        </tr>
      ))}
    </HubTable>
  );
}

function Controls({
  state,
  busy,
  onFault,
  onClear,
  onMode,
}: {
  state: UfmSimState;
  busy: boolean;
  onFault: (body: AddUfmFaultBody) => void;
  onClear: () => void;
  onMode: (mode: UfmCreateConflict) => void;
}) {
  const other: UfmCreateConflict = state.createConflict === 'conflict' ? 'upsert' : 'conflict';
  return (
    <div className="border-border-dim space-y-2 rounded-md border px-3 py-2 text-[11px]">
      <div className="text-text-muted">
        UFM {state.version} · repeated create answers{' '}
        <span className="text-text-primary" data-testid="ufm-create-conflict">
          {state.createConflict === 'conflict' ? '400 (conflict)' : '200 (upsert)'}
        </span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {FAULT_PRESETS.map((preset) => (
          <SvcBtn
            key={preset.label}
            label={preset.label}
            title={preset.title}
            disabled={busy}
            onClick={() => onFault(preset.body)}
          />
        ))}
        <SvcBtn label="clear faults" disabled={busy || state.faults.length === 0} onClick={onClear} />
        <SvcBtn label={`switch to ${other}`} disabled={busy} onClick={() => onMode(other)} />
      </div>
      <div data-testid="ufm-faults" className="text-text-muted">
        {state.faults.length === 0 ? 'no active faults' : state.faults.map(faultText).join(' · ')}
      </div>
    </div>
  );
}

export function UfmPage() {
  const toast = useToast();
  const view = tsr.getUfmSim.useQuery({ queryKey: ['ufm-sim'], refetchInterval: usePoll(2000) });
  const addFault = tsr.addUfmFault.useMutation();
  const clearFaults = tsr.clearUfmFaults.useMutation();
  const setMode = tsr.setUfmCreateConflict.useMutation();
  const busy = addFault.isPending || clearFaults.isPending || setMode.isPending;

  const settle = (what: string) => ({
    onSuccess: (res: { status: number; body: unknown }) => {
      if (res.status !== 200) toast.error(bodyError(res.body) ?? `${what} failed`);
      void view.refetch();
    },
    onError: (err: unknown) => toast.error(thrownBodyError(err) ?? `${what} failed`),
  });

  const error = errText(view.data, view.error);
  const body = view.data?.status === 200 ? view.data.body : null;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <SectionHeading>UFM</SectionHeading>
        {body?.url && <span className="text-text-dim font-mono text-[11px]">{body.url}</span>}
      </div>
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {view.isPending && <div className="text-text-dim text-xs">loading…</div>}
      {body && !body.enabled && (
        <div data-testid="ufm-off" className="border-border-dim text-text-muted rounded-md border px-3 py-2 text-xs">
          {body.available ? (
            <>
              The simulated UFM is off. Set <code>ufmSim.enable = true</code> on the Config page, or in
              devenv.local.nix, to run ufm-sim and the ufm plugin on the hub and bridges.
            </>
          ) : (
            <>
              The simulated UFM needs the ufm plugin (<code>packages/plugins/ufm</code>), which this tree does not have,
              so <code>ufmSim.enable</code> is read-only here.
            </>
          )}
        </div>
      )}
      {body?.readError && <ErrorBanner>ufm-sim unreadable — {body.readError}</ErrorBanner>}
      {body?.state && (
        <>
          <Controls
            state={body.state}
            busy={busy}
            onFault={(fault) => addFault.mutate({ body: fault }, settle('inject fault'))}
            onClear={() => clearFaults.mutate({ body: {} }, settle('clear faults'))}
            onMode={(mode) => setMode.mutate({ body: { mode } }, settle('switch mode'))}
          />
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <div className="space-y-2">
              <h3 className="text-text-muted text-xs font-semibold uppercase">Partitions</h3>
              <PartitionsTable partitions={body.state.partitions} />
            </div>
            <div className="space-y-2">
              <h3 className="text-text-muted text-xs font-semibold uppercase">Requests</h3>
              <RequestLog requests={body.state.requests} />
            </div>
          </div>
        </>
      )}
    </div>
  );
}
