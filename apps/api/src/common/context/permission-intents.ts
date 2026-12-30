import { isMutatingPermission, permissionKey } from '@repo/auth/rbac';
import type { EventOutcome } from '@repo/database';
import { HUB_APP_PERMISSIONS } from 'src/permissions/permissions.constants';
import type { PermissionIntent } from './context.service';

/** The intent bookkeeping every capture path shares; ContextService satisfies it structurally. */
export interface IntentSource {
  readonly hasSupersededIntents: boolean;
  drainIntents(): PermissionIntent[];
}

function deduplicateIntents(intents: PermissionIntent[]): PermissionIntent[] {
  const seen = new Set<string>();
  const unique: PermissionIntent[] = [];
  for (const intent of intents) {
    const key = `${intent.resource}\0${intent.action}\0${intent.denied}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(intent);
  }
  return unique;
}

/** `options` is the @AuditAction decorator's fallback pair, taken structurally so this stays
 *  independent of the event-log module. */
export function selectIntents(
  source: IntentSource,
  options: { resource: string; action: string } | undefined,
): PermissionIntent[] {
  // A tier 1 emit supersedes its gate's intent, so its row is already written and a synthetic
  // one would duplicate it. An allowed read gate is no such row: it must not suppress the fallback.
  const superseded = source.hasSupersededIntents;
  // Denied intents survive classification: a refused read is the security signal, and the
  // caller never reaches the success-path logger that would otherwise record it.
  const drained = source
    .drainIntents()
    .filter(
      (intent) =>
        intent.denied || isMutatingPermission(HUB_APP_PERMISSIONS, permissionKey(intent.resource, intent.action)),
    );
  // Explicit service requirePermission calls and the active-record policy proxy can both record
  // the same gate within one request; collapse duplicates so the event log emits one row per action.
  if (drained.length > 0) return deduplicateIntents(drained);
  if (superseded || !options) return drained;

  return [{ id: 'synthetic', resource: options.resource, action: options.action, denied: false, finalized: false }];
}

export function resolveOutcome(intent: PermissionIntent, error: unknown): EventOutcome {
  if (intent.denied) return 'DENIED';
  // Any handler error, including a business 403 thrown after the check passed.
  if (error !== undefined) return 'FAILED';
  return 'SUCCEEDED';
}
