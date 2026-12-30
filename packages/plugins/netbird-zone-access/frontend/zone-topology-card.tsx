import { Button } from '@repo/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@repo/ui/components/table';
import { ListChecks, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';

import type { LedgerRow, NetbirdZoneSummary, PlanResult, ReconcileResult } from '../schemas';
import { client } from './api';
import { describeKinds, responseError, thrownError } from './messages';

export function describeReconcile(result: ReconcileResult): string {
  if (result.plan !== undefined) return 'Plan mode: the reconcile sent nothing to NetBird. The plan lists its writes.';
  if (!result.tornDown) return describeKinds(result);
  return result.deletedKinds.length === 0
    ? 'The zone is soft-deleted or pending approval and the teardown removed nothing. A delete that failed keeps its ledger row, and the hub log names it.'
    : `The zone is soft-deleted or pending approval and was torn down. Deleted: ${result.deletedKinds.join(', ')}.`;
}

function PlanView({ plan }: { plan: PlanResult }) {
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">
        {plan.tornDown ? 'Teardown plan' : 'Reconcile plan'}: {describeKinds(plan)}
      </p>
      {plan.plan.length === 0 ? (
        <p className="text-muted-foreground text-sm">The reconcile would send no write to NetBird.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Write</TableHead>
              <TableHead>Object</TableHead>
              <TableHead>Name</TableHead>
              <TableHead>NetBird ID</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {plan.plan.map((entry, index) => (
              <TableRow key={`${index}-${entry.op}-${entry.target}`}>
                <TableCell className="font-medium">{entry.op}</TableCell>
                <TableCell>{entry.target}</TableCell>
                <TableCell>{entry.name ?? '—'}</TableCell>
                <TableCell className="font-mono text-xs">{entry.id ?? '—'}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

function LedgerTable({ rows }: { rows: LedgerRow[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Kind</TableHead>
          <TableHead>NetBird ID</TableHead>
          <TableHead>Created</TableHead>
          <TableHead>Updated</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.id}>
            <TableCell className="font-medium">{row.kind}</TableCell>
            <TableCell className="font-mono text-xs">{row.externalId}</TableCell>
            <TableCell>{new Date(row.createdAt).toLocaleString()}</TableCell>
            <TableCell>{new Date(row.updatedAt).toLocaleString()}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function ZoneTopologyCard({ zone, revision }: { zone: NetbirdZoneSummary; revision: number }) {
  const [ledger, setLedger] = useState<LedgerRow[] | null>(null);
  const [ledgerError, setLedgerError] = useState<string | null>(null);
  const [ledgerRevision, setLedgerRevision] = useState(0);
  const [plan, setPlan] = useState<PlanResult | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<'plan' | 'reconcile' | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLedger(null);
    setLedgerError(null);
    client
      .netbirdListLedger({ params: { zoneId: zone.id } })
      .then((res) => {
        if (cancelled) return;
        if (res.status === 200) setLedger(res.body);
        else setLedgerError(responseError(res));
      })
      .catch((e: unknown) => {
        if (!cancelled) setLedgerError(thrownError(e));
      });
    return () => {
      cancelled = true;
    };
  }, [zone.id, revision, ledgerRevision]);

  const runPlan = async () => {
    setPending('plan');
    setMessage(null);
    setError(null);
    try {
      const res = await client.netbirdPlanZone({ params: { zoneId: zone.id } });
      if (res.status === 200) setPlan(res.body);
      else setError(responseError(res));
    } catch (e) {
      setError(thrownError(e));
    } finally {
      setPending(null);
    }
  };

  const runReconcile = async () => {
    setPending('reconcile');
    setMessage(null);
    setError(null);
    try {
      const res = await client.netbirdReconcileZone({ params: { zoneId: zone.id }, body: {} });
      if (res.status === 200) {
        const { plan: planned } = res.body;
        setPlan(planned === undefined ? null : { ...res.body, plan: planned });
        setMessage(describeReconcile(res.body));
        setLedgerRevision((value) => value + 1);
      } else {
        setError(responseError(res));
      }
    } catch (e) {
      setError(thrownError(e));
    } finally {
      setPending(null);
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between">
        <div className="space-y-1">
          <CardTitle>Zone topology</CardTitle>
          <CardDescription>
            {zone.deletedAt === null
              ? 'Plan the reconcile of this zone before you run it, and read which NetBird objects the ledger holds for it. A zone that is pending approval is torn down instead.'
              : 'This zone is soft-deleted. A reconcile tears down the NetBird objects the ledger still holds for it.'}
          </CardDescription>
        </div>
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" onClick={runPlan} disabled={pending !== null}>
            <ListChecks className="mr-2 h-4 w-4" />
            {pending === 'plan' ? 'Planning…' : 'Plan'}
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={runReconcile} disabled={pending !== null}>
            <RefreshCw className="mr-2 h-4 w-4" />
            {pending === 'reconcile' ? 'Reconciling…' : zone.deletedAt === null ? 'Reconcile zone' : 'Tear down zone'}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {error ? (
          <p className="text-destructive text-sm">{error}</p>
        ) : message ? (
          <p className="text-muted-foreground text-sm">{message}</p>
        ) : null}
        {plan && <PlanView plan={plan} />}
        <div className="space-y-2">
          <p className="text-sm font-medium">Ledger</p>
          {ledgerError ? (
            <p className="text-destructive text-sm">{ledgerError}</p>
          ) : ledger === null ? (
            <p className="text-muted-foreground text-sm">Loading ledger…</p>
          ) : ledger.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              No ledger rows. The zone has never been reconciled, or its teardown removed them.
            </p>
          ) : (
            <LedgerTable rows={ledger} />
          )}
        </div>
      </CardContent>
    </Card>
  );
}
