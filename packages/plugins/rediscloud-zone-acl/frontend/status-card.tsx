import type { PluginActionGate } from '@hydrahost/plugin-sdk/react';
import { Badge } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { Progress } from '@repo/ui/components/progress';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@repo/ui/components/table';
import { formatShortDateTime, unwrapErrorMessage } from '@repo/utils';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Square } from 'lucide-react';

import type { LastRun, Run, RunPhase, Status } from '../schemas';
import { STATUS_QUERY_KEY, tsr } from './client';
import { databaseBadgeVariant } from './format';

type ReconcileMutation = ReturnType<typeof tsr.rediscloudZoneAclReconcile.useMutation>;

const PHASE_LABELS: Record<RunPhase, string> = {
  provision: 'Provisioning zones',
  secret: 'Writing zone secrets',
  teardown: 'Tearing down deleted zones',
};

export function summarizeReconcile(result: LastRun['result']): string {
  const counts = `${result.createdZoneIds.length} created, ${result.adoptedZoneIds.length} adopted, ${result.deactivatedZoneIds.length} torn down, ${result.ruleUpdatedZoneIds.length} rules updated, ${result.errors.length} errors, ${result.drift.length} drift findings`;
  return result.mode === 'plan'
    ? `Plan mode, nothing sent to RedisCloud: would have made ${counts}.`
    : `Created ${result.createdZoneIds.length}, adopted ${result.adoptedZoneIds.length}, torn down ${result.deactivatedZoneIds.length}, rules updated ${result.ruleUpdatedZoneIds.length}, errors ${result.errors.length}, drift ${result.drift.length}.`;
}

function RunProgress({
  run,
  zoneNames,
  cancelRequestedBy,
  cancelling,
  cancelGate,
  onCancel,
}: {
  run: Run;
  zoneNames: Map<string, string>;
  cancelRequestedBy: string | null;
  cancelling: boolean;
  cancelGate: PluginActionGate;
  onCancel: () => void;
}) {
  const percent = run.total > 0 ? Math.round((run.done / run.total) * 100) : 0;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium">Run in progress</p>
        {cancelGate.visible ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onCancel}
            disabled={cancelGate.disabled || cancelRequestedBy !== null || cancelling}
          >
            <Square className="mr-2 h-4 w-4" />
            {cancelRequestedBy !== null ? 'Cancelling…' : 'Cancel run'}
          </Button>
        ) : null}
      </div>
      {cancelRequestedBy !== null ? (
        <p className="text-muted-foreground text-sm">
          Cancelled by {cancelRequestedBy}; the run stops at its next zone or database wait.
        </p>
      ) : null}
      <p className="text-sm">
        {run.trigger === 'manual' ? `Started by ${run.startedBy ?? 'an operator'}` : 'Nightly run'}
        {run.zoneId ? ` for zone ${zoneNames.get(run.zoneId) ?? run.zoneId}` : ''} at{' '}
        {formatShortDateTime(run.startedAt)}
      </p>
      <p className="text-muted-foreground text-sm">
        {PHASE_LABELS[run.phase]}: {run.done} of {run.total}
      </p>
      <Progress value={percent} />
    </div>
  );
}

function LastRunSummary({ lastRun, zoneNames }: { lastRun: LastRun; zoneNames: Map<string, string> }) {
  const { result } = lastRun;
  return (
    <div className="space-y-3">
      <p className="text-sm">
        {lastRun.trigger === 'manual' ? `Manual run by ${lastRun.startedBy ?? 'an operator'}` : 'Nightly run'}
        {lastRun.zoneId ? ` for zone ${zoneNames.get(lastRun.zoneId) ?? lastRun.zoneId}` : ''}, finished{' '}
        {formatShortDateTime(lastRun.finishedAt)}
      </p>
      <p className="text-muted-foreground text-sm">{summarizeReconcile(result)}</p>
      {lastRun.failure ? <p className="text-destructive text-sm">Stopped early: {lastRun.failure}</p> : null}
      {result.errors.length > 0 ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Zone</TableHead>
              <TableHead>Error</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {result.errors.map((entry, index) => (
              <TableRow key={`${entry.zoneId}-${index}`}>
                <TableCell className="font-medium">{zoneNames.get(entry.zoneId) ?? entry.zoneId}</TableCell>
                <TableCell className="text-sm break-all">{entry.message}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}
      {result.drift.length > 0 ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Zone</TableHead>
              <TableHead>Drift</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {result.drift.map((entry) => (
              <TableRow key={`${entry.zoneId}-${entry.kind}`}>
                <TableCell className="font-medium">{zoneNames.get(entry.zoneId) ?? entry.zoneId}</TableCell>
                <TableCell className="text-sm">{entry.kind}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}
    </div>
  );
}

export function StatusCard({
  status,
  statusPending,
  statusError,
  zoneNames,
  busy,
  reconcile,
  reconcileGate,
  cancelGate,
}: {
  status: Status | null;
  statusPending: boolean;
  statusError: string | null;
  zoneNames: Map<string, string>;
  busy: boolean;
  reconcile: ReconcileMutation;
  reconcileGate: PluginActionGate;
  cancelGate: PluginActionGate;
}) {
  const queryClient = useQueryClient();
  const running = status?.running ?? null;

  const cancel = tsr.rediscloudZoneAclCancel.useMutation({
    onSuccess: () => queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY }),
  });

  const reconcileSummary = reconcile.data?.status === 200 ? summarizeReconcile(reconcile.data.body) : null;
  const reconcileError = reconcile.error ? unwrapErrorMessage(reconcile.error) : null;

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between">
        <div className="space-y-1">
          <CardTitle>Reconcile</CardTitle>
          <CardDescription>
            Adopts existing ACLs, creates missing ones, delivers credentials to zone controllers as zone secrets, and
            tears down deleted zones. Runs nightly; each ACL change waits for the database to return to active.
            Reconciling every zone here runs synchronously and can take a while — leave the page open until it returns.
          </CardDescription>
        </div>
        {reconcileGate.visible ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => reconcile.mutate({ body: {} })}
            disabled={reconcileGate.disabled || busy}
          >
            <RefreshCw className="mr-2 h-4 w-4" />
            {reconcile.isPending ? 'Reconciling…' : 'Reconcile all zones'}
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-4">
        {statusPending ? (
          <p className="text-muted-foreground text-sm">Loading status…</p>
        ) : !status ? (
          <p className="text-destructive text-sm">{statusError ?? 'Could not load the RedisCloud status.'}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="text-muted-foreground">Database</span>
              <span className="font-mono">
                {status.subscriptionName} / {status.databaseName}
              </span>
              {status.databaseStatus ? (
                <Badge variant={databaseBadgeVariant(status.databaseStatus)} size="sm">
                  {status.databaseStatus}
                </Badge>
              ) : (
                <span className="text-destructive">{status.databaseStatusError ?? 'status unavailable'}</span>
              )}
            </div>
            {reconcileError ? <p className="text-destructive text-sm">{reconcileError}</p> : null}
            {reconcileSummary && !running ? <p className="text-muted-foreground text-sm">{reconcileSummary}</p> : null}
            {running ? (
              <RunProgress
                run={running}
                zoneNames={zoneNames}
                cancelRequestedBy={status.cancelRequestedBy}
                cancelling={cancel.isPending}
                cancelGate={cancelGate}
                onCancel={() => cancel.mutate({ body: {} })}
              />
            ) : null}
            {status.lastRun ? (
              <LastRunSummary lastRun={status.lastRun} zoneNames={zoneNames} />
            ) : (
              <p className="text-muted-foreground text-sm">No run recorded yet.</p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
