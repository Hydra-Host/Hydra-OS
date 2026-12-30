import { Button } from '@repo/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { RefreshCw } from 'lucide-react';
import { useState } from 'react';

import type { ReconcileAllResult } from '../schemas';
import { client } from './api';
import { responseError, thrownError } from './messages';

export function summarizeReconcileAll(result: ReconcileAllResult): string {
  const tornDown = result.results.filter((zone) => zone.tornDown).length;
  const reconciled = result.results.length - tornDown;
  return [
    result.mode === 'plan'
      ? `Plan mode, nothing sent to NetBird: planned ${reconciled} zones and ${tornDown} teardowns, ${result.errors.length} errors.`
      : `Reconciled ${reconciled} zones, tore down ${tornDown}, ${result.errors.length} errors.`,
    result.deferredZoneIds.length > 0 ? `${result.deferredZoneIds.length} teardowns left for the next pass.` : '',
    result.stuckZoneIds.length > 0 ? `${result.stuckZoneIds.length} teardowns removed nothing.` : '',
    result.unknownZoneIds.length > 0 ? `${result.unknownZoneIds.length} ledgered zones have no Zone row.` : '',
  ]
    .filter((part) => part !== '')
    .join(' ');
}

export function ReconcileAllCard({ onReconciled }: { onReconciled: () => void }) {
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setRunning(true);
    setMessage(null);
    setError(null);
    try {
      const res = await client.netbirdReconcileAllZones({ body: {} });
      if (res.status === 200) {
        setMessage(summarizeReconcileAll(res.body));
        onReconciled();
      } else {
        setError(responseError(res));
      }
    } catch (e) {
      setError(thrownError(e));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between">
        <div className="space-y-1">
          <CardTitle>Reconcile every zone</CardTitle>
          <CardDescription>
            Converges the NetBird objects of every approved zone, then tears down the soft-deleted and pending-approval
            zones the ledger still holds, a few per pass.
          </CardDescription>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={run} disabled={running}>
          <RefreshCw className="mr-2 h-4 w-4" />
          {running ? 'Reconciling…' : 'Reconcile all zones'}
        </Button>
      </CardHeader>
      <CardContent>
        {error ? (
          <p className="text-destructive text-sm">{error}</p>
        ) : message ? (
          <p className="text-muted-foreground text-sm">{message}</p>
        ) : (
          <p className="text-muted-foreground text-sm">
            The same pass runs every night. Use this to converge right after a change to zone topology.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
