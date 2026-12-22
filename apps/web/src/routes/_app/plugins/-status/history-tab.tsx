import type { PluginLayerPending, PluginManagementState, PluginRevision } from '@repo/api-client';
import { Alert, AlertDescription, AlertTitle } from '@repo/ui/components/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@repo/ui/components/alert-dialog';
import { Badge } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import { Skeleton } from '@repo/ui/components/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@repo/ui/components/table';
import { formatShortDateTime } from '@repo/utils';
import { useState } from 'react';
import { toast } from 'sonner';

import { tsr } from '~/lib/api';

import {
  NO_PROCESS_TEXT,
  NO_SNAPSHOT_STEP_TEXT,
  PLUGIN_MANAGEMENT_KEY,
  usePluginManagement,
} from './use-plugin-management';

const REVISIONS_KEY = [...PLUGIN_MANAGEMENT_KEY, 'revisions'] as const;

function hubsOn(state: PluginManagementState, revision: number): string {
  if (state.processes.length === 0) return revision === state.appliedRevision ? NO_PROCESS_TEXT : '—';
  const count = state.processes.filter((process) => process.revision === revision).length;
  return `${count} of ${state.processes.length}`;
}

function removedText(pending: PluginLayerPending | null): string {
  if (pending === null || pending.edits.length === 0) return '';
  const count = pending.edits.length === 1 ? '1 pending edit' : `${pending.edits.length} pending edits`;
  const authors = pending.authors.length > 0 ? ` of ${pending.authors.join(', ')}` : '';
  return `It removes ${count}${authors}. `;
}

// a rollback stores a whole layer document, grants included, so it needs both write permissions
function rollbackBlock(state: PluginManagementState): string | undefined {
  if (!state.snapshotStepSeen) return NO_SNAPSHOT_STEP_TEXT;
  if (!state.canWriteGrants) return 'A rollback needs the permission plugin-grants:write.';
  return undefined;
}

/** The applied revisions of the whole config layer, so the tab is the same for each plugin. */
export function HistoryTab({ onRollbackPrepared }: { onRollbackPrepared: () => void }) {
  const { state, restart, isError: stateFailed, busy, rollback } = usePluginManagement();
  const { data, isPending, isError } = tsr.listPluginRevisions.useQuery({ queryKey: REVISIONS_KEY });
  const [target, setTarget] = useState<number>();

  const unavailable = (
    <Alert variant="destructive">
      <AlertTitle>Revisions are not available</AlertTitle>
      <AlertDescription>
        The hub did not return the plugin config revisions. Reload the page to try again.
      </AlertDescription>
    </Alert>
  );
  // the hook leaves the state undefined on a failure too, so the failure is read before the loading case
  if (stateFailed) return unavailable;
  if (isPending || state === undefined)
    return <Skeleton className="h-32 w-full" data-testid="plugin-history-loading" />;
  if (isError || data.status !== 200) return unavailable;
  const { revisions } = data.body;
  if (revisions.length === 0) return <p className="text-text-muted text-sm">No revisions.</p>;

  const blocked = rollbackBlock(state);
  const action = (revision: PluginRevision) => {
    if (revision.number === state.appliedRevision) {
      // in recovery a restart alone does not load the applied revision
      return !restart.awaiting || state.recovery !== null ? (
        <Badge>Applied</Badge>
      ) : (
        <Badge variant="warning">Waits for restart</Badge>
      );
    }
    if (!state.canWriteConfig) return null;
    return (
      <Button
        variant="outline"
        size="sm"
        aria-label={`Roll back to revision ${revision.number}`}
        disabled={blocked !== undefined || busy}
        onClick={() => setTarget(revision.number)}
      >
        Roll back
      </Button>
    );
  };
  const confirm = () => {
    if (target === undefined) return;
    // the hook reports a failed request, so a rejection here needs no second message
    rollback(target).then(
      (next) => {
        // the hub discards the pending set when the layer already equals the applied revision
        if (next.pending !== null) return onRollbackPrepared();
        toast.info(`Pending changes discarded. The config layer already equals revision ${target}.`);
      },
      () => undefined,
    );
    setTarget(undefined);
  };

  return (
    <div className="space-y-3">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Revision</TableHead>
            <TableHead>Author</TableHead>
            <TableHead>Applied</TableHead>
            <TableHead>Changes</TableHead>
            <TableHead>Hubs on it</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {revisions.map((revision) => (
            <TableRow key={revision.number}>
              <TableCell className="text-text-primary font-medium">{revision.number}</TableCell>
              <TableCell className="max-w-48 break-all whitespace-normal" title={revision.authorEmail ?? 'unknown'}>
                {revision.authorEmail ?? 'unknown'}
              </TableCell>
              <TableCell>
                <time dateTime={revision.appliedAt} title={revision.appliedAt}>
                  {formatShortDateTime(revision.appliedAt)}
                </time>
              </TableCell>
              <TableCell>{revision.changes.length}</TableCell>
              <TableCell>{hubsOn(state, revision.number)}</TableCell>
              <TableCell className="text-right">{action(revision)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <p className="text-text-muted text-sm">
        {state.canWriteConfig && blocked !== undefined
          ? blocked
          : 'A rollback replaces the pending changes with one change that makes the config layer equal to the old revision. It applies nothing.'}
      </p>

      <AlertDialog open={target !== undefined} onOpenChange={(open) => !open && setTarget(undefined)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{`Roll back to revision ${target}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {`This replaces the pending changes with one change that makes the config layer equal to revision ${target}. ${removedText(state.pending)}Nothing takes effect before an apply and a restart of the hub.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirm}>Prepare the rollback</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
