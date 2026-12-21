import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import type {
  NomadAllocsQuery,
  NomadAllocsResult,
  NomadAllocSummary,
  NomadDispatchRequest,
  NomadDispatchResult,
  NomadJobQuery,
  NomadJobReadResult,
  NomadJobRequest,
  NomadJobTask,
  NomadJobTaskGroup,
  NomadLogsQuery,
  NomadLogsResult,
  NomadNode,
  NomadNodesQuery,
  NomadNodesResult,
  NomadPlanResult,
  NomadStartRequest,
  NomadStartResult,
  NomadStartupStatus,
  NomadStatusQuery,
  NomadStopRequest,
  NomadStopResult,
  NomadSubmitResult,
  NomadValidateResult,
  NomadVarCopyRequest,
  NomadVarCopyResult,
  NomadVarDeleteRequest,
  NomadVarDeleteResult,
  NomadVarExistsRequest,
  NomadVarExistsResult,
  NomadVariables,
  NomadVarMergeRequest,
  NomadVarMergeResult,
  NomadVarUpsertRequest,
  NomadVarUpsertResult,
} from '../schemas';
import { VAR_COPY_DEADLINE_MS, VAR_DELETE_DEADLINE_MS, VAR_MERGE_DEADLINE_MS } from '../schemas';
import { BRIDGE_SERVICES_JOBSPEC_ID, loadJobspec } from './jobspecs';
import { NomadClient } from './nomad.client';
import { isNomadNotFound } from './nomad.errors';
import { DEFAULT_HARD_TIMEOUT_MS, DEFAULT_SOFT_TIMEOUT_MS, evaluateNomadStartup } from './startup-status';
import type {
  NomadAllocStub,
  NomadDriverInfo,
  NomadJobDetailTask,
  NomadJobDetailTaskGroup,
  NomadNodeDetail,
  NomadNodeStub,
  NomadParsedJob,
} from './types/nomad-api';

const ParsedJobIdSchema = z.object({ ID: z.string(), Name: z.string().optional() }).passthrough();
const PlanDiffTypeSchema = z.object({ Type: z.string() });

/** HCL source + serialized variables forwarded to the register `Submission` (submit only). */
type ResolvedSubmission = { source: string | undefined; variables: string };

/** Serialize variables for Nomad parse. Strip `job_name` only for shipped jobspecs (plugin-level ID). */
function encodeVariables(variables: NomadVariables | undefined, stripJobName: boolean): string {
  if (!variables) return '';
  let hclVars: NomadVariables = variables;
  if (stripJobName) {
    const { job_name: _jobName, ...rest } = variables;
    hclVars = rest;
  }
  if (Object.keys(hclVars).length === 0) return '';
  return JSON.stringify(hclVars);
}

/** Read-merge-write attempts before a var-merge gives up on a variable another writer keeps changing. */
export const VAR_MERGE_MAX_ATTEMPTS = 5;

export { VAR_COPY_DEADLINE_MS, VAR_DELETE_DEADLINE_MS, VAR_MERGE_DEADLINE_MS };

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

// Shared var-merge/var-copy/var-delete deadline: each Nomad request gets the time left, and `abortedPhase` says
// whether the deadline cut a read or a mutation in flight.
function startVarDeadline(operation: 'merge' | 'delete' | 'copy', limitMs: number) {
  const deadline = Date.now() + limitMs;
  let signal: AbortSignal | undefined;
  let mutating = false;
  return {
    expired: (): boolean => Date.now() >= deadline,
    /** The signal for the next Nomad request; `isMutation` marks a write or delete, not a read. */
    nextRequest(isMutation: boolean): AbortSignal {
      mutating = isMutation;
      signal = AbortSignal.timeout(Math.max(deadline - Date.now(), 1));
      return signal;
    },
    /** `null` when the last request was not cut off by the deadline. */
    abortedPhase: (): 'read' | 'mutation' | null => (signal?.aborted ? (mutating ? 'mutation' : 'read') : null),
    /** The deadline error text; `suffix` says when it passed and whether anything was changed. */
    message: (suffix: string): string => `${operation} deadline of ${limitMs}ms passed ${suffix}`,
  };
}

/** Key-by-key equality of two variable Items maps (values compared verbatim). */
function variableItemsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a);
  return aKeys.length === Object.keys(b).length && aKeys.every((key) => b[key] === a[key]);
}

function mapNodeDrivers(drivers: Record<string, NomadDriverInfo> | null | undefined): NomadNode['drivers'] {
  const mapped: NomadNode['drivers'] = {};
  for (const [name, info] of Object.entries(drivers ?? {})) {
    mapped[name] = {
      detected: info.Detected ?? null,
      healthy: info.Healthy ?? null,
    };
  }
  return mapped;
}

function mapNodeStub(node: NomadNodeStub): NomadNode {
  return {
    id: node.ID,
    name: node.Name,
    status: node.Status,
    schedulingEligibility: node.SchedulingEligibility,
    datacenter: node.Datacenter ?? null,
    nodePool: node.NodePool ?? null,
    address: node.Address ?? null,
    version: node.Version ?? null,
    drivers: mapNodeDrivers(node.Drivers),
    meta: null,
  };
}

function mapAllocStub(alloc: NomadAllocStub): NomadAllocSummary {
  return {
    id: alloc.ID,
    name: alloc.Name ?? null,
    nodeId: alloc.NodeID ?? null,
    nodeName: alloc.NodeName ?? null,
    clientStatus: alloc.ClientStatus,
    taskGroup: alloc.TaskGroup ?? null,
    tasks: Object.entries(alloc.TaskStates ?? {}).map(([task, state]) => ({
      task,
      state: state.State,
      failed: state.Failed,
      finishedAt: state.FinishedAt ?? null,
    })),
    createTime: alloc.CreateTime ?? null,
    modifyTime: alloc.ModifyTime ?? null,
  };
}

function mapJobTask(task: NomadJobDetailTask): NomadJobTask {
  return {
    task: task.Name ?? '',
    config: task.Config ?? null,
    resources: {
      cpu: task.Resources?.CPU ?? null,
      memoryMB: task.Resources?.MemoryMB ?? null,
    },
    env: task.Env ?? null,
  };
}

function mapJobTaskGroup(group: NomadJobDetailTaskGroup): NomadJobTaskGroup {
  return { name: group.Name ?? '', tasks: (group.Tasks ?? []).map(mapJobTask) };
}

/** Detail reads carry Meta; agent version comes from Attributes["nomad.version"]. */
function mapNodeDetail(node: NomadNodeDetail): NomadNode {
  return {
    id: node.ID,
    name: node.Name,
    status: node.Status,
    schedulingEligibility: node.SchedulingEligibility,
    datacenter: node.Datacenter ?? null,
    nodePool: node.NodePool ?? null,
    address: node.HTTPAddr ?? null,
    version: node.Attributes?.['nomad.version'] ?? null,
    drivers: mapNodeDrivers(node.Drivers),
    meta: node.Meta ?? {},
  };
}

/** Resolve / validate / plan / submit / status / stop against NomadClient (no proprietary deps). */
@Injectable()
export class NomadJobsService {
  constructor(private readonly client: NomadClient) {}

  async validate(input: NomadJobRequest): Promise<NomadValidateResult> {
    let job: NomadParsedJob;
    let jobId: string | null = null;
    try {
      ({ job, jobId } = await this.resolveJob(input));
    } catch (error) {
      return {
        status: 'error',
        errors: [errorMessage(error)],
        warnings: null,
        jobId: null,
      };
    }

    try {
      const response = await this.client.validateJob({
        job,
        namespace: input.namespace,
      });
      const validationErrors = response.ValidationErrors ?? [];
      const hasErrors = validationErrors.length > 0 || Boolean(response.Error);
      if (hasErrors) {
        const errors = response.Error ? [...validationErrors, response.Error] : validationErrors;
        return {
          status: 'error',
          errors,
          warnings: response.Warnings ?? null,
          job,
          jobId,
        };
      }
      return { status: 'ok', warnings: response.Warnings ?? null, job, jobId };
    } catch (error) {
      return {
        status: 'error',
        errors: [errorMessage(error)],
        warnings: null,
        job,
        jobId,
      };
    }
  }

  async plan(input: NomadJobRequest): Promise<NomadPlanResult> {
    let job: NomadParsedJob;
    let jobId: string;
    try {
      ({ job, jobId } = await this.resolveJob(input));
    } catch (error) {
      return {
        status: 'error',
        error: errorMessage(error),
        diffSummary: null,
        failedPlacements: false,
        warnings: null,
        jobId: null,
      };
    }

    try {
      const response = await this.client.planJob({
        jobId,
        job,
        namespace: input.namespace,
        diff: input.diff ?? true,
      });
      const failedPlacements = response.FailedTGAllocs != null && Object.keys(response.FailedTGAllocs).length > 0;
      const diffType = PlanDiffTypeSchema.safeParse(response.Diff);
      return {
        status: 'ok',
        error: null,
        diffSummary: diffType.success ? `plan ${diffType.data.Type.toLowerCase()}` : 'plan ok',
        failedPlacements,
        warnings: response.Warnings ?? null,
        jobId,
      };
    } catch (error) {
      return {
        status: 'error',
        error: errorMessage(error),
        diffSummary: null,
        failedPlacements: false,
        warnings: null,
        jobId,
      };
    }
  }

  /** Create-or-update via POST /v1/jobs; job id from parsed Job JSON (or job_name for shipped specs). */
  async submit(input: NomadJobRequest): Promise<NomadSubmitResult> {
    let job: NomadParsedJob;
    let jobId: string;
    let submission: ResolvedSubmission;
    try {
      ({ job, jobId, submission } = await this.resolveJob(input));
    } catch (error) {
      return {
        status: 'error',
        error: errorMessage(error),
        evalId: null,
        jobId: null,
        submittedAt: null,
      };
    }

    try {
      // Submission persists the HCL + variables on the job so the Nomad UI shows the spec and edits keep them.
      const response = await this.client.submitParsedJob({
        job,
        namespace: input.namespace,
        source: submission.source,
        variables: submission.variables || undefined,
      });
      return {
        status: 'ok',
        error: null,
        evalId: response.EvalID,
        jobId,
        submittedAt: new Date().toISOString(),
      };
    } catch (error) {
      return {
        status: 'error',
        error: errorMessage(error),
        evalId: null,
        jobId,
        submittedAt: null,
      };
    }
  }

  /** Upsert that replaces the Items wholesale and is not check-and-set; a Variable with several writers uses varMerge. */
  async varUpsert(input: NomadVarUpsertRequest): Promise<NomadVarUpsertResult> {
    const { path, items, namespace, createOnly } = input;
    try {
      const current = await this.client.getVariable({ path, namespace });
      if (current && (createOnly || variableItemsEqual(current.Items, items))) {
        return { status: 'unchanged', path, error: null };
      }
      await this.client.putVariable({ path, items, namespace });
      const readBack = await this.client.getVariable({ path, namespace });
      if (!readBack || !variableItemsEqual(readBack.Items, items)) {
        // Static reason only: the diff itself would leak values into logs and receipts.
        return {
          status: 'error',
          path,
          error: 'post-write verification failed: read-back differs from the write',
        };
      }
      return { status: 'written', path, error: null };
    } catch (error) {
      return { status: 'error', path, error: errorMessage(error) };
    }
  }

  /** Metadata-only existence check: one prefix list per path, matched exactly; Items are never fetched. */
  async varExists(input: NomadVarExistsRequest): Promise<NomadVarExistsResult> {
    const { namespace } = input;
    const paths = [...new Set(input.paths)];
    try {
      const found = await Promise.all(
        paths.map(async (path) => {
          const stubs = await this.client.listVariables({
            prefix: path,
            namespace,
          });
          return stubs.some((stub) => stub.Path === path);
        }),
      );
      return {
        status: 'ok',
        present: paths.filter((_path, index) => found[index]),
        missing: paths.filter((_path, index) => !found[index]),
        error: null,
      };
    } catch (error) {
      return {
        status: 'error',
        present: [],
        missing: [],
        error: errorMessage(error),
      };
    }
  }

  /** Check-and-set merge of the given keys; a conflict re-reads and retries, and no attempt starts past the deadline. */
  async varMerge(input: NomadVarMergeRequest): Promise<NomadVarMergeResult> {
    return this.mergeWithLimit(input, startVarDeadline('merge', VAR_MERGE_DEADLINE_MS));
  }

  /** The check-and-set loop shared by varMerge and varCopy; one deadline covers every request of the call. */
  private async mergeWithLimit(
    input: NomadVarMergeRequest,
    limit: ReturnType<typeof startVarDeadline>,
  ): Promise<NomadVarMergeResult> {
    const { path, items, namespace, keepExisting } = input;
    const deadlineResult = (suffix: string): NomadVarMergeResult => ({
      status: 'error',
      path,
      error: limit.message(suffix),
      changedKeys: [],
      driftedKeys: [],
    });
    try {
      for (let attempt = 0; attempt < VAR_MERGE_MAX_ATTEMPTS; attempt++) {
        if (limit.expired()) {
          return deadlineResult('before a check-and-set write was acknowledged; no further attempt was started');
        }
        const current = await this.client.getVariable({ path, namespace }, { signal: limit.nextRequest(false) });
        const stored = current?.Items ?? {};
        const wanted = keepExisting
          ? Object.fromEntries(Object.entries(items).filter(([key]) => !Object.hasOwn(stored, key)))
          : items;
        // keepExisting leaves a stored value alone even when it differs from the requested one. That difference is
        // reported by key name so the caller can tell a stale value from an equal one; values never leave here.
        const driftedKeys = keepExisting
          ? Object.keys(items).filter((key) => Object.hasOwn(stored, key) && stored[key] !== items[key])
          : [];
        const merged = { ...stored, ...wanted };
        if (current && variableItemsEqual(stored, merged)) {
          return {
            status: 'unchanged',
            path,
            error: null,
            changedKeys: [],
            driftedKeys,
          };
        }
        if (current && current.ModifyIndex === undefined) {
          return {
            status: 'error',
            path,
            error: 'Nomad returned no ModifyIndex, so a check-and-set write is impossible',
            changedKeys: [],
            driftedKeys: [],
          };
        }
        // The read took time too: never start the write once the deadline has passed.
        if (limit.expired()) {
          return deadlineResult('after the read and before the write was started; nothing was written');
        }
        const result = await this.client.putVariableCas(
          { path, items: merged, namespace, cas: current?.ModifyIndex ?? 0 },
          { signal: limit.nextRequest(true) },
        );
        if (result.status === 'written') {
          const changedKeys = Object.keys(wanted).filter((key) => stored[key] !== wanted[key]);
          return {
            status: 'written',
            path,
            error: null,
            changedKeys,
            driftedKeys,
          };
        }
      }
      return {
        status: 'error',
        path,
        error: `check-and-set conflict persisted after ${VAR_MERGE_MAX_ATTEMPTS} attempts; another writer keeps changing the variable`,
        changedKeys: [],
        driftedKeys: [],
      };
    } catch (error) {
      const aborted = limit.abortedPhase();
      if (aborted) {
        return deadlineResult(
          aborted === 'mutation'
            ? 'while a check-and-set write was in flight; the write may or may not have been applied, so seed again to read the result'
            : 'while reading the variable; nothing was written',
        );
      }
      return {
        status: 'error',
        path,
        error: errorMessage(error),
        changedKeys: [],
        driftedKeys: [],
      };
    }
  }

  /** Copies one Variable's Items to another path inside the plugin; keys stored there are kept unless keepExisting is false. */
  async varCopy(input: NomadVarCopyRequest): Promise<NomadVarCopyResult> {
    const { from, to, namespace } = input;
    const keepExisting = input.keepExisting ?? true;
    const failed = (error: string): NomadVarCopyResult => ({
      status: 'error',
      from,
      to,
      error,
      copiedKeys: [],
    });
    if (from === to) {
      return failed('from and to must be different paths');
    }
    const limit = startVarDeadline('copy', VAR_COPY_DEADLINE_MS);
    let source: { Items: Record<string, string> } | null;
    try {
      source = await this.client.getVariable({ path: from, namespace }, { signal: limit.nextRequest(false) });
    } catch (error) {
      return failed(
        limit.abortedPhase()
          ? limit.message('while reading the source variable; nothing was written')
          : errorMessage(error),
      );
    }
    if (!source || Object.keys(source.Items).length === 0) {
      return { status: 'absent', from, to, error: null, copiedKeys: [] };
    }
    const merged = await this.mergeWithLimit({ path: to, items: source.Items, namespace, keepExisting }, limit);
    if (merged.status === 'error') {
      return failed(merged.error ?? 'copy failed');
    }
    return {
      status: merged.status === 'written' ? 'copied' : 'unchanged',
      from,
      to,
      error: null,
      copiedKeys: merged.changedKeys,
    };
  }

  /** Deletes one Variable by exact path; the read tells deleted from absent, and the Items never leave this method. */
  async varDelete(input: NomadVarDeleteRequest): Promise<NomadVarDeleteResult> {
    const { path, namespace } = input;
    const limit = startVarDeadline('delete', VAR_DELETE_DEADLINE_MS);
    const deadlineResult = (suffix: string): NomadVarDeleteResult => ({
      status: 'error',
      path,
      error: limit.message(suffix),
    });
    try {
      const current = await this.client.getVariable({ path, namespace }, { signal: limit.nextRequest(false) });
      if (current === null) {
        return { status: 'absent', path, error: null };
      }
      if (limit.expired()) {
        return deadlineResult('after the read and before the delete was started; nothing was deleted');
      }
      const existed = await this.client.deleteVariable({ path, namespace }, { signal: limit.nextRequest(true) });
      return { status: existed ? 'deleted' : 'absent', path, error: null };
    } catch (error) {
      const aborted = limit.abortedPhase();
      if (aborted) {
        return deadlineResult(
          aborted === 'mutation'
            ? 'while the delete was in flight; the Variable may or may not have been deleted'
            : 'while reading the variable; nothing was deleted',
        );
      }
      return { status: 'error', path, error: errorMessage(error) };
    }
  }

  async status(query: NomadStatusQuery): Promise<NomadStartupStatus> {
    const softTimeoutMs = query.softTimeoutMs ?? DEFAULT_SOFT_TIMEOUT_MS;
    const hardTimeoutMs = query.hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS;
    const elapsedMs =
      query.elapsedMs ?? (query.submittedAt ? Math.max(0, Date.now() - Date.parse(query.submittedAt)) : 0);
    const oneShot = query.oneShot ?? false;

    try {
      const [allocations, job] = await Promise.all([
        this.client.getJobAllocations({
          jobId: query.jobId,
          namespace: query.namespace,
        }),
        this.client.getJob({ jobId: query.jobId, namespace: query.namespace }).catch(() => null),
      ]);

      const expectedTasksByGroup: Record<string, string[]> = {};
      for (const group of job?.TaskGroups ?? []) {
        expectedTasksByGroup[group.Name] = (group.Tasks ?? []).map((task) => task.Name);
      }

      return evaluateNomadStartup({
        allocations,
        elapsedMs,
        softTimeoutMs,
        hardTimeoutMs,
        oneShot,
        expectedTasksByGroup,
        jobStatus: job?.Status ?? null,
        jobVersion: job ? (job.Version ?? null) : null,
      });
    } catch (error) {
      if (isNomadNotFound(error)) {
        return {
          stage: 'failed',
          done: true,
          ok: false,
          tasks: [],
          failures: [`job not found: ${query.jobId}`],
          softTimeoutReached: elapsedMs >= softTimeoutMs,
          message: null,
        };
      }
      return {
        stage: 'failed',
        done: true,
        ok: false,
        tasks: [],
        failures: [errorMessage(error)],
        softTimeoutReached: elapsedMs >= softTimeoutMs,
        message: null,
      };
    }
  }

  /** List allocations for a job (dispatched child IDs included) via GET /v1/job/:jobId/allocations. */
  async allocs(query: NomadAllocsQuery): Promise<NomadAllocsResult> {
    try {
      const allocations = await this.client.getJobAllocations({
        jobId: query.jobId,
        namespace: query.namespace,
      });
      return {
        status: 'ok',
        error: null,
        jobId: query.jobId,
        allocs: allocations.map(mapAllocStub),
      };
    } catch (error) {
      return {
        status: 'error',
        error: errorMessage(error),
        jobId: query.jobId,
        allocs: [],
      };
    }
  }

  /** Read a registered job's task Config/Resources/Env via GET /v1/job/:jobId (deploy prefill). */
  async readJob(query: NomadJobQuery): Promise<NomadJobReadResult> {
    try {
      const job = await this.client.readJob({
        jobId: query.jobId,
        namespace: query.namespace,
      });
      return {
        status: 'ok',
        error: null,
        jobId: query.jobId,
        name: job.Name ?? null,
        jobStatus: job.Status ?? null,
        taskGroups: (job.TaskGroups ?? []).map(mapJobTaskGroup),
      };
    } catch (error) {
      return {
        status: 'error',
        error: errorMessage(error),
        notFound: isNomadNotFound(error),
        jobId: query.jobId,
        name: null,
        jobStatus: null,
        taskGroups: [],
      };
    }
  }

  /** Dispatch a parameterized job via POST /v1/job/:jobId/dispatch (payload base64-encoded in client). */
  async dispatch(input: NomadDispatchRequest): Promise<NomadDispatchResult> {
    try {
      const response = await this.client.dispatchJob({
        jobId: input.jobId,
        meta: input.meta,
        payload: input.payload,
        namespace: input.namespace,
      });
      return {
        status: 'ok',
        error: null,
        dispatchedJobId: response.DispatchedJobID,
        evalId: response.EvalID,
        jobId: input.jobId,
      };
    } catch (error) {
      return {
        status: 'error',
        error: errorMessage(error),
        dispatchedJobId: null,
        evalId: null,
        jobId: input.jobId,
      };
    }
  }

  /** Bounded single-shot log tail via GET /v1/client/fs/logs/:allocId (plain=true, follow=false). */
  async logs(query: NomadLogsQuery): Promise<NomadLogsResult> {
    const { allocId, task, type, origin, offset } = query;
    try {
      const text = await this.client.getAllocLogs({
        allocId,
        task,
        type,
        origin,
        offset,
        namespace: query.namespace,
      });
      return {
        status: 'ok',
        error: null,
        text,
        allocId,
        task,
        type,
        origin,
        offset,
      };
    } catch (error) {
      return {
        status: 'error',
        error: errorMessage(error),
        text: null,
        allocId,
        task,
        type,
        origin,
        offset,
      };
    }
  }

  /** List nodes via GET /v1/nodes, or one node (with Meta) via GET /v1/node/:id when nodeId is set. */
  async nodes(query: NomadNodesQuery): Promise<NomadNodesResult> {
    try {
      if (query.nodeId) {
        const node = await this.client.getNode({ nodeId: query.nodeId });
        return { status: 'ok', error: null, nodes: [mapNodeDetail(node)] };
      }
      const nodes = await this.client.listNodes();
      return { status: 'ok', error: null, nodes: nodes.map(mapNodeStub) };
    } catch (error) {
      return { status: 'error', error: errorMessage(error), nodes: [] };
    }
  }

  /** Registers a stopped job again from the definition Nomad kept, with Stop cleared; a running job is left alone. */
  async start(input: NomadStartRequest): Promise<NomadStartResult> {
    const { jobId, namespace } = input;
    const failed = (error: unknown): NomadStartResult => ({
      status: 'error',
      error: errorMessage(error),
      notFound: isNomadNotFound(error),
      evalId: null,
      jobId,
      wasStopped: false,
    });
    try {
      const job = await this.client.readJob({ jobId, namespace });
      if (job.Stop !== true) {
        return {
          status: 'ok',
          error: null,
          evalId: null,
          jobId,
          wasStopped: false,
        };
      }
      const response = await this.client.submitParsedJob({
        job: { ...job, ID: job.ID ?? jobId, Stop: false },
        namespace,
      });
      return {
        status: 'ok',
        error: null,
        evalId: response.EvalID,
        jobId,
        wasStopped: true,
      };
    } catch (error) {
      return failed(error);
    }
  }

  /** Stop/deregister via Nomad DELETE /v1/job/{id}; purge=true also removes GC history. */
  async stop(input: NomadStopRequest): Promise<NomadStopResult> {
    const purge = input.purge ?? false;
    try {
      const response = await this.client.deregisterJob({
        jobId: input.jobId,
        namespace: input.namespace,
        purge,
      });
      return {
        status: 'ok',
        error: null,
        evalId: response.EvalID,
        jobId: input.jobId,
        purge,
      };
    } catch (error) {
      return {
        status: 'error',
        error: errorMessage(error),
        notFound: isNomadNotFound(error),
        evalId: null,
        jobId: input.jobId,
        purge,
      };
    }
  }

  /** Submission source is the HCL we parsed (or the caller's `source` for a pre-parsed job). */
  private async resolveJob(input: NomadJobRequest): Promise<{
    job: NomadParsedJob;
    jobId: string;
    submission: ResolvedSubmission;
  }> {
    if (input.job) {
      const jobId = ParsedJobIdSchema.parse(input.job).ID;
      const submission = {
        source: input.source,
        variables: encodeVariables(input.variables, false),
      };
      return { job: input.job, jobId, submission };
    }

    // Inline jobHCL: variables pass through and the parsed Job.ID wins. Shipped jobspec: strip
    // plugin-only job_name, override ID post-parse (HCL labels can't interpolate), align Namespace.
    const usesShippedJobspec = input.jobHCL === undefined;
    const effectiveNamespace = input.namespace ?? this.client.defaultNamespace;
    const jobHCL = input.jobHCL ?? loadJobspec(input.jobspecId ?? BRIDGE_SERVICES_JOBSPEC_ID);
    const variablesForParse = usesShippedJobspec
      ? { ...input.variables, namespace: effectiveNamespace }
      : input.variables;
    const encodedVariables = encodeVariables(variablesForParse, usesShippedJobspec);
    const submission = {
      source: input.source ?? jobHCL,
      variables: encodedVariables,
    };
    const parsed = ParsedJobIdSchema.parse(
      await this.client.parseJob({
        jobHCL,
        variables: encodedVariables,
        namespace: input.namespace,
      }),
    );
    if (!usesShippedJobspec) {
      if (input.namespace) {
        return {
          job: { ...parsed, Namespace: input.namespace },
          jobId: parsed.ID,
          submission,
        };
      }
      return { job: parsed, jobId: parsed.ID, submission };
    }
    const fromVar = input.variables?.job_name;
    const jobId = typeof fromVar === 'string' && fromVar.length > 0 ? fromVar : parsed.ID;
    const job: NomadParsedJob = {
      ...parsed,
      ID: jobId,
      Name: jobId,
      Namespace: effectiveNamespace,
    };
    return { job, jobId, submission };
  }
}
