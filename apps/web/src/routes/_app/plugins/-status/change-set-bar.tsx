import type {
  PluginCheckResult,
  PluginLayerChange,
  PluginLayerPending,
  PluginManagementState,
  PluginStatusRow,
} from '@repo/api-client';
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
import { Button } from '@repo/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@repo/ui/components/dialog';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { SpokePartsNote } from './spoke-parts-note';
import { isManaged, NO_SNAPSHOT_STEP_TEXT, usePluginManagement } from './use-plugin-management';

interface BarProps {
  /** Whether the dialog with the pending changes shows. The page owns it, because a rollback opens it too. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The status rows of the page, which say what a plugin runs outside the hub. */
  rows: PluginStatusRow[];
}

const CHECK_SCOPE_TEXT =
  'The check covers the config only. Plugin migrations and plugin startup run at the next start of the hub.';
const READ_ONLY_TEXT = 'You do not have permission to change the plugin configuration.';

function changeKey(change: PluginLayerChange): string {
  return [change.area, change.subject, change.key].join(':');
}

function countText(pending: PluginLayerPending): string {
  return pending.changes.length === 1 ? '1 pending change' : `${pending.changes.length} pending changes`;
}

function PendingChange({ change, row }: { change: PluginLayerChange; row: PluginStatusRow | undefined }) {
  return (
    <li className="border-border border-t px-3 py-2 first:border-t-0">
      <span className="text-text-muted block">
        {[change.subject, change.area, change.key].filter((part) => part !== undefined).join(' · ')}
      </span>
      {change.before !== undefined && (
        <del className="text-status-offline block no-underline">{`- ${JSON.stringify(change.before)}`}</del>
      )}
      {change.after !== undefined && (
        <ins className="text-status-online block no-underline">{`+ ${JSON.stringify(change.after)}`}</ins>
      )}
      {change.area === 'enabled' && row !== undefined && <SpokePartsNote row={row} />}
    </li>
  );
}

function CheckOutcome({ result }: { result: PluginCheckResult }) {
  return (
    <>
      {result.ok ? (
        <Alert variant="success">
          <AlertDescription>Check passed: the config passes the config checks.</AlertDescription>
        </Alert>
      ) : (
        <Alert variant="destructive">
          <AlertTitle>Check failed: the config does not pass the config checks.</AlertTitle>
          <AlertDescription>
            <ul className="list-disc pl-5">
              {result.errors.map((error) => (
                <li key={error}>{error}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      {result.warnings.length > 0 && (
        <Alert variant="warning">
          <AlertTitle>The config checks give these warnings.</AlertTitle>
          <AlertDescription>
            <ul className="list-disc pl-5">
              {result.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
    </>
  );
}

function sameWarnings(acknowledged: string[] | undefined, latest: string[]): boolean {
  if (acknowledged === undefined || acknowledged.length !== latest.length) return false;
  const seen = [...acknowledged].sort();
  return [...latest].sort().every((warning, index) => warning === seen[index]);
}

function applyBlock(
  state: PluginManagementState,
  pending: PluginLayerPending,
  result: PluginCheckResult | undefined,
): string | undefined {
  if (!state.snapshotStepSeen) return NO_SNAPSHOT_STEP_TEXT;
  if (pending.changes.length === 0) return 'There is nothing to apply. Discard the pending edits.';
  if (pending.changes.some((change) => change.area === 'grant') && !state.canWriteGrants) {
    return 'This change set holds a grant change. Apply needs the permission plugin-grants:write.';
  }
  if (result?.ok === false) return 'The check failed. Change the set, then check again.';
  return undefined;
}

/** The shared pending change set of the hub: its size, its diff, and Check, Apply and Discard. */
export function ChangeSetBar({ open, onOpenChange, rows }: BarProps) {
  const { state, isError, busy, check, apply, discard } = usePluginManagement();
  const [checked, setChecked] = useState<PluginCheckResult>();
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  // a set that another operator applied or discarded takes the open dialog with it, so the next set does not
  // open by itself. only the loss of a set closes: a rollback asks for the dialog before its set arrives.
  const hasPending = state !== undefined && state.pending !== null;
  const hadPending = useRef(hasPending);
  useEffect(() => {
    if (hadPending.current && !hasPending && open) onOpenChange(false);
    hadPending.current = hasPending;
  }, [hasPending, open, onOpenChange]);

  if (isError) {
    return (
      <Alert variant="destructive">
        <AlertTitle>Plugin management is not available</AlertTitle>
        <AlertDescription>
          The hub did not return its plugin management state. Reload the page to try again.
        </AlertDescription>
      </Alert>
    );
  }
  if (state === undefined || !isManaged(state.management)) return null;
  const { pending } = state;
  if (pending === null) return null;

  // a check result is about the version that the hub checked, so an edit of any operator drops it
  const result = checked?.version === pending.version ? checked : undefined;
  const nextRevision = (state.appliedRevision ?? 0) + 1;

  // a viewer without the permission reads the set and gets no action
  const readOnly = !state.canWriteConfig;
  const blocked = readOnly ? READ_ONLY_TEXT : applyBlock(state, pending, result);

  // the hook reports a failed request, so a rejection here needs no second message
  const runCheck = () => {
    onOpenChange(true);
    check().then(setChecked, () => undefined);
  };
  // the hub checks again at the apply, so this check only saves the user a refused request
  const checkThenApply = async () => {
    const acknowledged = result?.ok === true ? result.warnings : undefined;
    const outcome = await check();
    setChecked(outcome);
    if (!outcome.ok || outcome.version !== pending.version) return;
    // warnings stop the apply until the user has read exactly these warnings
    if (outcome.warnings.length > 0 && !sameWarnings(acknowledged, outcome.warnings)) return;
    const next = await apply();
    toast.success(`Stored as revision ${next.appliedRevision ?? nextRevision}. Restart the hub to use it.`);
    onOpenChange(false);
  };
  const runApply = () => {
    onOpenChange(true);
    checkThenApply().catch(() => undefined);
  };
  const runDiscard = () => {
    setConfirmDiscard(false);
    discard().then(
      () => onOpenChange(false),
      () => undefined,
    );
  };

  const actions = (applyLabel: string) => (
    <>
      <Button variant="outline" size="sm" disabled={busy} onClick={runCheck}>
        Check
      </Button>
      <Button size="sm" disabled={blocked !== undefined || busy} onClick={runApply}>
        {applyLabel}
      </Button>
    </>
  );

  return (
    <>
      <section
        aria-label="Pending plugin config changes"
        className="border-border flex flex-wrap items-center gap-2 rounded-lg border p-3"
      >
        <Button variant="outline" size="sm" onClick={() => onOpenChange(true)}>
          {countText(pending)}
        </Button>
        {blocked !== undefined && <p className="text-text-muted text-sm">{blocked}</p>}
        <span className="flex-1" />
        {!readOnly && actions('Apply')}
      </section>

      <Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Pending changes</DialogTitle>
            <DialogDescription>
              {state.appliedRevision === null
                ? 'Compared with an empty database layer. No revision is applied.'
                : `Compared with revision ${state.appliedRevision}.`}
              {pending.authors.length > 0 && ` Edited by ${pending.authors.join(', ')}.`}
              {` ${CHECK_SCOPE_TEXT}`}
            </DialogDescription>
          </DialogHeader>
          {result !== undefined && <CheckOutcome result={result} />}
          {result?.ok === true && result.warnings.length > 0 && !readOnly && (
            <p className="text-sm">Read the warnings, then select Apply to store the set.</p>
          )}
          {pending.changes.length === 0 ? (
            <p className="text-text-muted text-sm">The pending edits change nothing in the applied layer.</p>
          ) : (
            <ul
              aria-label="Changes"
              className="border-border max-h-[50vh] overflow-auto rounded-lg border font-mono text-sm break-words"
            >
              {pending.changes.map((change) => (
                <PendingChange
                  key={changeKey(change)}
                  change={change}
                  row={rows.find((candidate) => candidate.package === change.subject)}
                />
              ))}
            </ul>
          )}
          {blocked !== undefined && <p className="text-text-muted text-sm">{blocked}</p>}
          <DialogFooter>
            {!readOnly && (
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirmDiscard(true)}>
                Discard all
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              Close
            </Button>
            {!readOnly && actions(`Apply as revision ${nextRevision}`)}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={confirmDiscard} onOpenChange={setConfirmDiscard}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{`Discard ${countText(pending)}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {`Each operator shares this change set, and the discard drops it for all of them. ${
                pending.authors.length > 0 ? `Edited by ${pending.authors.join(', ')}. ` : ''
              }The applied revisions do not change.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep the changes</AlertDialogCancel>
            <AlertDialogAction onClick={runDiscard}>Discard the changes</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
