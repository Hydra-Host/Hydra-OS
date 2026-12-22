import type { PluginLayerChange } from '@repo/api-client';
import { Badge } from '@repo/ui/components/badge';

export type PendingMark = 'change' | 'removal';

const PENDING_TEXT: Record<PendingMark, string> = { change: 'Pending change', removal: 'Pending removal' };

export function pendingMark(change: PluginLayerChange | undefined): PendingMark | undefined {
  if (change === undefined) return undefined;
  return change.after === undefined ? 'removal' : 'change';
}

// the applied layer wins over the booted row
export function settledValue<T>(pending: PluginLayerChange | undefined, applied: T | undefined, booted: T): T {
  return pending === undefined ? (applied ?? booted) : booted;
}

export function awaitsRestart<T>(pending: PluginLayerChange | undefined, applied: T | undefined, booted: T): boolean {
  return pending === undefined && applied !== undefined && applied !== booted;
}

/** Beside an edit control: a pending change of the value, an applied value that the hub does not run yet, and its lock. */
export function EditMarks({
  pending,
  waitsForRestart = false,
  lock,
}: {
  pending?: PendingMark;
  waitsForRestart?: boolean;
  lock?: string;
}) {
  return (
    <>
      {pending !== undefined && <Badge variant="warning">{PENDING_TEXT[pending]}</Badge>}
      {waitsForRestart && <Badge variant="outline">Waits for restart</Badge>}
      {lock !== undefined && <span className="text-text-muted text-xs font-normal">{`Set by ${lock}`}</span>}
    </>
  );
}
