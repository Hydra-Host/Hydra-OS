import type {
  PluginBootProcess,
  PluginCheckResult,
  PluginLayerChange,
  PluginLayerEdit,
  PluginLayerLock,
  PluginManagementState,
  PluginManagementValue,
} from '@repo/api-client';
import { isRecord, unwrapErrorMessage } from '@repo/utils';
import { createContext, createElement, type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { tsr } from '~/lib/api';

export const PLUGIN_STATUS_KEY = ['plugins', 'status'] as const;
/** Also the prefix of the revision list key, so one invalidation refreshes both. */
export const PLUGIN_MANAGEMENT_KEY = ['plugins', 'management'] as const;

export const CONFLICT_TEXT =
  'Another operator changed the pending changes. The page shows the new set. Look at it, then try again.';
export const NO_SNAPSHOT_STEP_TEXT = 'Edits are not available until the start of the hub runs the snapshot step.';

export const NO_PROCESS_TEXT = 'No hub process reports yet.';

/** A hub that predates the switch reports none, which is the same as off. */
export function isManaged(management: PluginManagementValue | undefined): boolean {
  return management !== undefined && management !== 'off';
}

export const RESTART_POLL_INTERVAL_MS = 10_000;

export interface RestartState {
  /** True while the hub must restart, or until every live process reports the applied revision. */
  awaiting: boolean;
  /** The live processes that run another revision than the applied one. */
  lagging: PluginBootProcess[];
}

const SETTLED: RestartState = { awaiting: false, lagging: [] };

/** A restart is confirmed only when every live process runs the applied revision. An empty process list confirms nothing. */
export function restartStateOf(state: PluginManagementState | undefined): RestartState {
  if (state === undefined) return SETTLED;
  const lagging = state.processes.filter((process) => process.revision !== state.appliedRevision);
  const confirmed = state.processes.length > 0 && lagging.length === 0;
  return { awaiting: state.restartRequired || (state.appliedRevision !== null && !confirmed), lagging };
}

export interface PluginManagement {
  /** Undefined while the state loads and when the hub does not return it. */
  state: PluginManagementState | undefined;
  /** The one restart state that the banner, the poll, the history badge and the marks read. */
  restart: RestartState;
  isError: boolean;
  /** Whether the caller can change the pending change set on this hub. Grant edits also need `canWriteGrants`. */
  editable: boolean;
  /** True while a write or a check runs, and until the state that a write changed is read again. */
  busy: boolean;
  /** True when the hub stored the edit. False after a failure, which the hook reports: it never rejects. `onRefused` gets the text of the failure. */
  edit(edit: PluginLayerEdit, onRefused?: (message: string) => void): Promise<boolean>;
  /** The same as `edit` for several edits, which the hub stores as one step: all of them, or none. */
  editMany(edits: PluginLayerEdit[], onRefused?: (message: string) => void): Promise<boolean>;
  check(): Promise<PluginCheckResult>;
  apply(): Promise<PluginManagementState>;
  discard(): Promise<PluginManagementState>;
  /** Makes the pending set equal to the revision and applies nothing. No pending set comes back when the layer equals it. */
  rollback(number: number): Promise<PluginManagementState>;
  /** The environment variable that sets the value, or undefined when no variable does. */
  isLocked(area: PluginLayerLock['area'], subject: string, key?: string): string | undefined;
  /** The pending changes of one package name, contract id or plugin id. */
  pendingFor(subject: string): PluginLayerChange[];
}

// the write mutations are silent, so that a stale version gets its own text in place of the hub message.
// isConflict of cascade-delete-offer is the same test, but that module pulls the permission hooks in here.
function refusalText(error: unknown): string {
  const conflict = isRecord(error) && error.status === 409;
  return conflict ? CONFLICT_TEXT : unwrapErrorMessage(error, 'The hub refused the plugin config change.');
}

function report(error: unknown): void {
  toast.error(refusalText(error));
}

function refused(onRefused: ((message: string) => void) | undefined): (error: unknown) => false {
  return (error) => {
    onRefused?.(refusalText(error));
    return false;
  };
}

/** The version that the next write sends: the pending set, or the cleared set after an apply or a discard. */
function writeVersion(state: PluginManagementState | undefined): number {
  return state === undefined ? 0 : (state.pending?.version ?? state.pendingVersion);
}

function usePluginManagementSource(): PluginManagement {
  const queryClient = tsr.useQueryClient();
  const query = tsr.getPluginManagement.useQuery({
    queryKey: PLUGIN_MANAGEMENT_KEY,
    // a failed poll keeps the last state, so the poll goes on while the hub is down for its restart
    refetchInterval: ({ state: { data } }) =>
      restartStateOf(data?.status === 200 ? data.body : undefined).awaiting ? RESTART_POLL_INTERVAL_MS : false,
  });
  const silent = { meta: { silent: true } };
  const putEdit = tsr.addPluginLayerEdit.useMutation(silent);
  const putEdits = tsr.addPluginLayerEdits.useMutation(silent);
  const checkPending = tsr.checkPluginLayerPending.useMutation(silent);
  const applyPending = tsr.applyPluginLayerPending.useMutation(silent);
  const discardPending = tsr.discardPluginLayerPending.useMutation(silent);
  const rollbackRevision = tsr.rollbackPluginRevision.useMutation(silent);

  // the count ends after the refetch, so no control sends the version that a write made stale
  const [running, setRunning] = useState(0);

  const state = query.data?.status === 200 ? query.data.body : undefined;
  const version = writeVersion(state);
  const restart = restartStateOf(state);

  // each poll tick while the hub restarts, and the tick that confirms the restart, refresh the status rows too
  const wasAwaiting = useRef(restart.awaiting);
  useEffect(() => {
    if (restart.awaiting || wasAwaiting.current) {
      void queryClient.invalidateQueries({ queryKey: PLUGIN_STATUS_KEY }, { cancelRefetch: false });
    }
    wasAwaiting.current = restart.awaiting;
  }, [restart.awaiting, query.dataUpdatedAt, queryClient]);

  async function track<T>(run: () => Promise<T>): Promise<T> {
    setRunning((count) => count + 1);
    try {
      return await run();
    } catch (error) {
      report(error);
      throw error;
    } finally {
      setRunning((count) => count - 1);
    }
  }

  // a refused write refreshes too: after a 409 the page must show the set of the other operator
  function write(send: () => Promise<{ body: PluginManagementState }>): Promise<PluginManagementState> {
    return track(async () => {
      try {
        return (await send()).body;
      } finally {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: PLUGIN_MANAGEMENT_KEY }),
          queryClient.invalidateQueries({ queryKey: PLUGIN_STATUS_KEY }),
        ]);
      }
    });
  }

  return {
    state,
    restart,
    isError: state === undefined && (query.isError || query.data !== undefined),
    editable: state !== undefined && isManaged(state.management) && state.canWriteConfig && state.snapshotStepSeen,
    busy: running > 0,
    edit: (edit, onRefused) =>
      write(() => putEdit.mutateAsync({ body: { edit, version } })).then(() => true, refused(onRefused)),
    editMany: (edits, onRefused) =>
      write(() => putEdits.mutateAsync({ body: { edits, version } })).then(() => true, refused(onRefused)),
    check: () =>
      track(async () => {
        const result = (await checkPending.mutateAsync({ body: {} })).body;
        if (result.version !== version) await queryClient.invalidateQueries({ queryKey: PLUGIN_MANAGEMENT_KEY });
        return result;
      }),
    apply: () => write(() => applyPending.mutateAsync({ body: { version } })),
    discard: () => write(() => discardPending.mutateAsync({ body: { version } })),
    rollback: (number) => write(() => rollbackRevision.mutateAsync({ params: { number }, body: { version } })),
    isLocked: (area, subject, key) =>
      state?.locks.find((lock) => lock.area === area && lock.subject === subject && lock.key === key)?.source,
    pendingFor: (subject) => state?.pending?.changes.filter((change) => change.subject === subject) ?? [],
  };
}

const ManagementContext = createContext<PluginManagement | undefined>(undefined);

// one state for the page, so each control sees the same busy flag and pending version
/** Mount it only on a hub where `isManaged` holds: it asks for the state at once. */
export function PluginManagementProvider({ children }: { children: ReactNode }) {
  return createElement(ManagementContext.Provider, { value: usePluginManagementSource() }, children);
}

export function usePluginManagement(): PluginManagement {
  const management = useContext(ManagementContext);
  if (management === undefined) throw new Error('usePluginManagement needs a PluginManagementProvider above it');
  return management;
}
