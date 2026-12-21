import { envDefault, envParsed, operatorOrgIdDefault } from '@hydrahost/plugin-sdk';
import { z } from 'zod';

/** Primary shipped jobspec id (filename without .hcl). Shared by contract + runtime allowlist. */
export const BRIDGE_SERVICES_JOBSPEC_ID = 'bridge-services' as const;

/** Allowlisted shipped jobspec ids — single source for Zod contract and filesystem loader. */
export const SHIPPED_JOBSPEC_IDS = [BRIDGE_SERVICES_JOBSPEC_ID] as const;
export type ShippedJobspecId = (typeof SHIPPED_JOBSPEC_IDS)[number];

/** Nomad plugin settings from host env (see README / plugins-config). Nothing hardcoded. */
export const NomadConfigSchema = z
  .object({
    address: z
      .string()
      .url()
      .default(envDefault('NOMAD_ADDR'))
      .describe('Nomad HTTP API base URL (NOMAD_ADDR), e.g. http://127.0.0.1:4646.'),
    token: z
      .string()
      .min(1)
      .default(envDefault('NOMAD_TOKEN'))
      .describe('Nomad ACL token SecretID (NOMAD_TOKEN). Sent as the X-Nomad-Token header.'),
    namespace: z
      .string()
      .min(1)
      .default(envDefault('NOMAD_NAMESPACE', 'default'))
      .describe('Nomad namespace for API requests (NOMAD_NAMESPACE). Defaults to "default".'),
    region: z
      .string()
      .default(envDefault('NOMAD_REGION'))
      .transform((value) => value || undefined)
      .pipe(z.string().min(1).optional())
      .describe('Nomad region (NOMAD_REGION). Omit to use the Nomad agent default.'),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .default(
        envParsed(
          'NOMAD_HTTP_TIMEOUT_MS',
          (raw) => {
            const value = Number(raw);
            return Number.isFinite(value) ? value : undefined;
          },
          30_000,
        ),
      )
      .describe('HTTP client timeout in milliseconds (NOMAD_HTTP_TIMEOUT_MS).'),
    tlsSkipVerify: z
      .boolean()
      .default(envParsed('NOMAD_SKIP_VERIFY', (raw) => ['true', '1'].includes(raw.toLowerCase()), false))
      .describe('When true, skip TLS certificate verification (NOMAD_SKIP_VERIFY). Intended for lab use only.'),
    adminOrganizationId: z
      .string()
      .default(operatorOrgIdDefault())
      .describe(
        'Organization UUID allowed to call the Nomad orchestration API (HYDRAOS_OPERATOR_ORG_ID). ' +
          'Empty string disables the org-id grant, leaving only the instance-operator designation.',
      ),
  })
  .describe('Nomad plugin settings.');

export type NomadConfig = z.infer<typeof NomadConfigSchema>;

export const NomadHealthResponseSchema = z
  .object({
    ok: z.literal(true),
    pluginId: z.literal('nomad'),
  })
  .describe('Liveness stub for the nomad plugin.');

/** Outcome of a single deploy step (validate, plan, or submit). */
export const NomadStepStatusSchema = z.enum(['ok', 'error', 'skipped']);
export type NomadStepStatus = z.infer<typeof NomadStepStatusSchema>;

export const NomadValidateResultSchema = z.object({
  status: NomadStepStatusSchema.describe('Outcome of the Nomad job validation step'),
  errors: z.array(z.string()).optional().describe('Nomad validation errors, if any'),
  warnings: z.string().nullable().optional().describe('Nomad validation warnings, null if none'),
  job: z.record(z.unknown()).optional().describe('Parsed Job JSON when parse succeeded (handy for plan/submit)'),
  jobId: z.string().nullable().optional().describe('Job ID from the parsed Job, null if unavailable'),
});
export type NomadValidateResult = z.infer<typeof NomadValidateResultSchema>;

export const NomadPlanResultSchema = z.object({
  status: NomadStepStatusSchema.describe('Outcome of the Nomad plan step'),
  error: z.string().nullable().optional().describe('Error message if the plan step failed'),
  diffSummary: z.string().nullable().optional().describe('Human-readable plan diff summary'),
  failedPlacements: z.boolean().describe('True if the plan reported FailedTGAllocs'),
  warnings: z.string().nullable().optional().describe('Nomad plan warnings, null if none'),
  jobId: z.string().nullable().optional().describe('Job ID used for the plan'),
});
export type NomadPlanResult = z.infer<typeof NomadPlanResultSchema>;

export const NomadSubmitResultSchema = z.object({
  status: NomadStepStatusSchema.describe('Outcome of the Nomad job submission step'),
  error: z.string().nullable().optional().describe('Error message if submission failed'),
  evalId: z.string().nullable().describe('Nomad evaluation ID on success, null otherwise'),
  jobId: z.string().nullable().describe('Registered Nomad job ID, null otherwise'),
  submittedAt: z.string().nullable().optional().describe('ISO 8601 submit time when status is ok'),
});
export type NomadSubmitResult = z.infer<typeof NomadSubmitResultSchema>;

/** Body for POST /plugins/nomad/stop (deregister). */
export const NomadStopRequestSchema = z
  .object({
    jobId: z.string().min(1).describe('Registered Nomad job ID to stop/deregister'),
    purge: z.boolean().optional().describe('When true, purge the job from Nomad GC history (default false)'),
    namespace: z.string().min(1).optional().describe('Nomad namespace override for this request'),
  })
  .describe('Stop/deregister a registered Nomad job');
export type NomadStopRequest = z.infer<typeof NomadStopRequestSchema>;

export const NomadStopResultSchema = z.object({
  status: NomadStepStatusSchema.describe('Outcome of the Nomad stop/deregister step'),
  error: z.string().nullable().optional().describe('Error message if stop failed'),
  notFound: z
    .boolean()
    .optional()
    .describe('True when Nomad answered 404 for the job (it is not registered); absent or false otherwise'),
  evalId: z.string().nullable().describe('Nomad evaluation ID on success, null otherwise'),
  jobId: z.string().nullable().describe('Job ID that was stopped, null if unavailable'),
  purge: z.boolean().describe('Whether purge was requested'),
});
export type NomadStopResult = z.infer<typeof NomadStopResultSchema>;

/** Body for POST /plugins/nomad/start. */
export const NomadStartRequestSchema = z
  .object({
    jobId: z.string().min(1).describe('Stopped (not purged) Nomad job ID to register again'),
    namespace: z.string().min(1).optional().describe('Nomad namespace override for this request'),
  })
  .describe('Re-register a stopped Nomad job from the definition Nomad still holds');
export type NomadStartRequest = z.infer<typeof NomadStartRequestSchema>;

export const NomadStartResultSchema = z.object({
  status: NomadStepStatusSchema.describe('Outcome of the Nomad start step'),
  error: z.string().nullable().optional().describe('Error message if the start failed'),
  notFound: z
    .boolean()
    .optional()
    .describe('True when Nomad answered 404 for the job (purged or never registered); absent or false otherwise'),
  evalId: z.string().nullable().describe('Nomad evaluation ID when the job was registered again, null otherwise'),
  jobId: z.string().describe('Job ID the result refers to'),
  wasStopped: z.boolean().describe('True when the job was stopped and this call registered it again'),
});
export type NomadStartResult = z.infer<typeof NomadStartResultSchema>;

/** Nomad Variable path grammar shared by the var routes: slash-separated, no leading/trailing/empty or dot segments. */
const NomadVariablePathSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/, 'path must be slash-separated segments of [A-Za-z0-9._~-]')
  // `.` and `..` would let a URL client normalize the request onto another Variable (e.g. acl/token/self)
  .refine((path) => path.split('/').every((segment) => segment !== '.' && segment !== '..'), {
    message: 'path segments must not be "." or ".."',
  });

/** Body for POST /plugins/nomad/var-upsert. */
export const NomadVarUpsertRequestSchema = z
  .object({
    path: NomadVariablePathSchema.describe(
      'Nomad Variable path to upsert (e.g. "brokkr-bridge/env"); no leading/trailing/empty segments',
    ),
    items: z
      .record(z.string())
      .refine((items) => Object.keys(items).length > 0, 'items must contain at least one key')
      .describe('Desired full Items map; the write replaces the stored Items wholesale'),
    namespace: z.string().min(1).optional().describe('Nomad namespace override for this request'),
    createOnly: z
      .boolean()
      .optional()
      .describe(
        'When true an existing variable is left as stored and reported unchanged, so a generated value is never rotated',
      ),
  })
  .describe(
    'Idempotent create-or-replace of one Nomad Variable; responses never echo values. Replaces the stored Items ' +
      'wholesale and without check-and-set, so it drops a key another writer added: use var-merge for any ' +
      'variable with more than one writer',
  );
export type NomadVarUpsertRequest = z.infer<typeof NomadVarUpsertRequestSchema>;

export const NomadVarUpsertResultSchema = z.object({
  status: z
    .enum(['written', 'unchanged', 'error'])
    .describe('written = value stored and verified; unchanged = stored Items already equal; error = see error'),
  path: z.string().describe('Variable path the result refers to'),
  error: z.string().nullable().describe('Failure reason when status is error; never contains variable values'),
});
export type NomadVarUpsertResult = z.infer<typeof NomadVarUpsertResultSchema>;

/** Upper bound on paths per var-exists call; keeps one request to a bounded fan-out of Nomad list calls. */
export const NOMAD_VAR_EXISTS_MAX_PATHS = 64;

/** Body for POST /plugins/nomad/var-exists. */
export const NomadVarExistsRequestSchema = z
  .object({
    paths: z
      .array(NomadVariablePathSchema)
      .min(1)
      .max(NOMAD_VAR_EXISTS_MAX_PATHS)
      .describe('Nomad Variable paths to check for existence (exact match, same grammar as var-upsert)'),
    namespace: z.string().min(1).optional().describe('Nomad namespace override for this request'),
  })
  .describe('Metadata-only existence check for a set of Nomad Variables; responses never carry values');
export type NomadVarExistsRequest = z.infer<typeof NomadVarExistsRequestSchema>;

export const NomadVarExistsResultSchema = z.object({
  status: z
    .enum(['ok', 'error'])
    .describe('ok = every path was checked; error = see error (present/missing are empty)'),
  present: z.array(z.string()).describe('Requested paths that exist in the namespace'),
  missing: z.array(z.string()).describe('Requested paths that do not exist in the namespace'),
  error: z.string().nullable().describe('Failure reason when status is error; never contains variable values'),
});
export type NomadVarExistsResult = z.infer<typeof NomadVarExistsResultSchema>;

/** Body for POST /plugins/nomad/var-merge. */
export const NomadVarMergeRequestSchema = z
  .object({
    path: NomadVariablePathSchema.describe('Nomad Variable path to merge into (e.g. "brokkr-bridge/env")'),
    items: z
      .record(z.string())
      .refine((items) => Object.keys(items).length > 0, 'items must contain at least one key')
      .describe('Keys to set; every other key already stored under the path is kept unchanged'),
    namespace: z.string().min(1).optional().describe('Nomad namespace override for this request'),
    keepExisting: z
      .boolean()
      .optional()
      .describe(
        'When true a requested key that is already stored keeps its stored value and only absent keys are set, ' +
          'so a generated value is never rotated; a stored value that differs from the requested one is reported in ' +
          'driftedKeys',
      ),
  })
  .describe('Check-and-set merge of keys into one Nomad Variable; responses never echo values');
export type NomadVarMergeRequest = z.infer<typeof NomadVarMergeRequestSchema>;

export const NomadVarMergeResultSchema = z.object({
  status: z
    .enum(['written', 'unchanged', 'error'])
    .describe(
      'written = merged Items stored; unchanged = the requested keys already held these values; error = see error',
    ),
  path: z.string().describe('Variable path the result refers to'),
  error: z.string().nullable().describe('Failure reason when status is error; never contains variable values'),
  changedKeys: z
    .array(z.string())
    .describe(
      'Requested key names whose stored value differed (or was absent) before the write; names only, never values. Empty unless status is written',
    ),
  driftedKeys: z
    .array(z.string())
    .default([])
    .describe(
      'With keepExisting: requested key names that were already stored with a different value and were left as stored; names only, never values. Always empty without keepExisting',
    ),
});
export type NomadVarMergeResult = z.infer<typeof NomadVarMergeResultSchema>;

/** Body for POST /plugins/nomad/var-copy. */
export const NomadVarCopyRequestSchema = z
  .object({
    from: NomadVariablePathSchema.describe('Nomad Variable path to read the Items from'),
    to: NomadVariablePathSchema.describe('Nomad Variable path the Items are merged into; must differ from from'),
    namespace: z.string().min(1).optional().describe('Nomad namespace override for this request'),
    keepExisting: z
      .boolean()
      .optional()
      .describe('Default true: a key already stored at the destination keeps its value and only absent keys are set'),
  })
  .describe('Copies one Nomad Variable to another path inside the plugin; responses never echo values');
export type NomadVarCopyRequest = z.infer<typeof NomadVarCopyRequestSchema>;

export const NomadVarCopyResultSchema = z.object({
  status: z
    .enum(['copied', 'unchanged', 'absent', 'error'])
    .describe(
      'copied = the destination changed; unchanged = it already held the keys; absent = no source Variable; error = see error',
    ),
  from: z.string().describe('Source path the result refers to'),
  to: z.string().describe('Destination path the result refers to'),
  error: z.string().nullable().describe('Failure reason when status is error; never contains variable values'),
  copiedKeys: z
    .array(z.string())
    .describe('Key names newly set at the destination; names only, never values. Empty unless status is copied'),
});
export type NomadVarCopyResult = z.infer<typeof NomadVarCopyResultSchema>;

/** Body for POST /plugins/nomad/var-delete. */
export const NomadVarDeleteRequestSchema = z
  .object({
    path: NomadVariablePathSchema.describe(
      'Exact Nomad Variable path to delete (e.g. "nomad/jobs/brokkr-zctrl-a1b2c/zone/zctrl"); one Variable, never a prefix',
    ),
    namespace: z.string().min(1).optional().describe('Nomad namespace override for this request'),
  })
  .describe('Delete one Nomad Variable by its exact path; the response never echoes values');
export type NomadVarDeleteRequest = z.infer<typeof NomadVarDeleteRequestSchema>;

export const NomadVarDeleteResultSchema = z.object({
  status: z
    .enum(['deleted', 'absent', 'error'])
    .describe('deleted = the Variable existed and is gone; absent = there was no such Variable; error = see error'),
  path: z.string().describe('Variable path the result refers to'),
  error: z.string().nullable().describe('Failure reason when status is error; never contains variable values'),
});
export type NomadVarDeleteResult = z.infer<typeof NomadVarDeleteResultSchema>;

/** No new var-merge attempt starts past this deadline; callers must cap at a higher value. */
export const VAR_MERGE_DEADLINE_MS = 15_000;

/** A var-copy is cut off past this deadline; callers must cap at a higher value. */
export const VAR_COPY_DEADLINE_MS = 15_000;

/** A var-delete read or delete request is aborted past this deadline; callers must cap at a higher value. */
export const VAR_DELETE_DEADLINE_MS = 8_000;

/** Query for GET /plugins/nomad/allocs. */
export const NomadAllocsQuerySchema = z.object({
  jobId: z
    .string()
    .min(1)
    .describe('Nomad job ID to list allocations for (dispatched child IDs like "facts/dispatch-..." work)'),
  namespace: z.string().min(1).optional().describe('Nomad namespace override for this request'),
});
export type NomadAllocsQuery = z.infer<typeof NomadAllocsQuerySchema>;

export const NomadAllocTaskStateSchema = z.object({
  task: z.string().describe('Task name'),
  state: z.string().describe('Raw Nomad task state (pending, running, dead)'),
  failed: z.boolean().describe('True if the task has Failed: true'),
  finishedAt: z.string().nullable().describe('ISO 8601 finish time, null if not finished or unavailable'),
});
export type NomadAllocTaskState = z.infer<typeof NomadAllocTaskStateSchema>;

export const NomadAllocSummarySchema = z.object({
  id: z.string().describe('Allocation ID'),
  name: z.string().nullable().describe('Allocation name, null if unavailable'),
  nodeId: z.string().nullable().describe('ID of the node the alloc is placed on, null if unavailable'),
  nodeName: z.string().nullable().describe('Name of the node the alloc is placed on, null if unavailable'),
  clientStatus: z.string().describe('Client status (pending, running, complete, failed, lost)'),
  taskGroup: z.string().nullable().describe('Task group name, null if unavailable'),
  tasks: z.array(NomadAllocTaskStateSchema).describe('Per-task state summary'),
  createTime: z.number().nullable().describe('Alloc CreateTime (Unix nanoseconds), null if unavailable'),
  modifyTime: z.number().nullable().describe('Alloc ModifyTime (Unix nanoseconds), null if unavailable'),
});
export type NomadAllocSummary = z.infer<typeof NomadAllocSummarySchema>;

export const NomadAllocsResultSchema = z.object({
  status: NomadStepStatusSchema.describe('Outcome of the Nomad allocations read'),
  error: z.string().nullable().optional().describe('Error message if the read failed'),
  jobId: z.string().describe('Job ID the allocations belong to'),
  allocs: z.array(NomadAllocSummarySchema).describe('Allocation summaries, empty on error'),
});
export type NomadAllocsResult = z.infer<typeof NomadAllocsResultSchema>;

/** Query for GET /plugins/nomad/job. */
export const NomadJobQuerySchema = z.object({
  jobId: z.string().min(1).describe('Registered Nomad job ID to read'),
  namespace: z.string().min(1).optional().describe('Nomad namespace override for this request'),
});
export type NomadJobQuery = z.infer<typeof NomadJobQuerySchema>;

export const NomadJobTaskSchema = z.object({
  task: z.string().describe('Task name'),
  config: z.record(z.unknown()).nullable().describe('Task driver Config (image, args, ...), null if unavailable'),
  resources: z
    .object({
      cpu: z.number().nullable().describe('CPU reservation in MHz, null if unavailable'),
      memoryMB: z.number().nullable().describe('Memory reservation in MB, null if unavailable'),
    })
    .describe('Task resource reservations'),
  env: z.record(z.string()).nullable().describe('Task Env key/value pairs, null if unavailable'),
});
export type NomadJobTask = z.infer<typeof NomadJobTaskSchema>;

export const NomadJobTaskGroupSchema = z.object({
  name: z.string().describe('Task group name'),
  tasks: z.array(NomadJobTaskSchema).describe('Tasks in the group'),
});
export type NomadJobTaskGroup = z.infer<typeof NomadJobTaskGroupSchema>;

export const NomadJobReadResultSchema = z.object({
  status: NomadStepStatusSchema.describe('Outcome of the Nomad job read'),
  error: z.string().nullable().optional().describe('Error message if the read failed'),
  notFound: z
    .boolean()
    .optional()
    .describe('True when Nomad answered 404 for the job (it is not registered); absent or false otherwise'),
  jobId: z.string().describe('Job ID that was read'),
  name: z.string().nullable().describe('Nomad job Name, null if unavailable'),
  jobStatus: z.string().nullable().describe('Nomad job Status (pending, running, dead), null if unavailable'),
  taskGroups: z.array(NomadJobTaskGroupSchema).describe('Task groups with task Config/Resources/Env, empty on error'),
});
export type NomadJobReadResult = z.infer<typeof NomadJobReadResultSchema>;

/** Body for POST /plugins/nomad/dispatch (parameterized job dispatch). */
export const NomadDispatchRequestSchema = z
  .object({
    jobId: z.string().min(1).describe('Parameterized Nomad job ID to dispatch'),
    meta: z
      .record(z.string())
      .optional()
      .describe('Dispatch metadata key/value pairs (must satisfy the job parameterized block)'),
    payload: z.string().optional().describe('Opaque payload string; base64-encoded by the plugin for Nomad Payload'),
    namespace: z.string().min(1).optional().describe('Nomad namespace override for this request'),
  })
  .describe('Dispatch an instance of a parameterized Nomad job');
export type NomadDispatchRequest = z.infer<typeof NomadDispatchRequestSchema>;

export const NomadDispatchResultSchema = z.object({
  status: NomadStepStatusSchema.describe('Outcome of the Nomad dispatch step'),
  error: z.string().nullable().optional().describe('Error message if dispatch failed'),
  dispatchedJobId: z.string().nullable().describe('Nomad DispatchedJobID on success, null otherwise'),
  evalId: z.string().nullable().describe('Nomad evaluation ID on success, null otherwise'),
  jobId: z.string().describe('Parent parameterized job ID the dispatch targeted'),
});
export type NomadDispatchResult = z.infer<typeof NomadDispatchResultSchema>;

export const NomadLogTypeSchema = z.enum(['stdout', 'stderr']);
export type NomadLogType = z.infer<typeof NomadLogTypeSchema>;

export const NomadLogOriginSchema = z.enum(['start', 'end']);
export type NomadLogOrigin = z.infer<typeof NomadLogOriginSchema>;

/** Query for GET /plugins/nomad/logs — a bounded single-shot tail, not a stream. */
export const NomadLogsQuerySchema = z.object({
  allocId: z.string().min(1).describe('Allocation ID to read logs from'),
  task: z.string().min(1).describe('Task name within the allocation'),
  type: NomadLogTypeSchema.default('stdout').describe('Log stream to read (stdout or stderr)'),
  origin: NomadLogOriginSchema.default('end').describe('Read from the start or the end of the log (default end)'),
  offset: z.coerce
    .number()
    .int()
    .nonnegative()
    .default(16_384)
    .describe('Byte offset relative to origin (with origin=end this is the tail size; default 16384)'),
  namespace: z.string().min(1).optional().describe('Nomad namespace override for this request'),
});
export type NomadLogsQuery = z.infer<typeof NomadLogsQuerySchema>;

export const NomadLogsResultSchema = z.object({
  status: NomadStepStatusSchema.describe('Outcome of the Nomad log read'),
  error: z.string().nullable().optional().describe('Error message if the read failed'),
  text: z.string().nullable().describe('Raw log text (plain=true), null on error'),
  allocId: z.string().describe('Allocation ID the logs were read from'),
  task: z.string().describe('Task name the logs were read from'),
  type: NomadLogTypeSchema.describe('Log stream that was read'),
  origin: NomadLogOriginSchema.describe('Origin the offset was applied to'),
  offset: z.number().describe('Byte offset that was applied'),
});
export type NomadLogsResult = z.infer<typeof NomadLogsResultSchema>;

/** Query for GET /plugins/nomad/nodes. */
export const NomadNodesQuerySchema = z.object({
  nodeId: z
    .string()
    .min(1)
    .optional()
    .describe('When set, read the single node via GET /v1/node/:id (includes meta); otherwise list all nodes'),
});
export type NomadNodesQuery = z.infer<typeof NomadNodesQuerySchema>;

export const NomadNodeDriverStatusSchema = z.object({
  detected: z.boolean().nullable().describe('Driver Detected flag, null when Nomad omits it'),
  healthy: z.boolean().nullable().describe('Driver Healthy flag, null when Nomad omits it'),
});
export type NomadNodeDriverStatus = z.infer<typeof NomadNodeDriverStatusSchema>;

export const NomadNodeSchema = z.object({
  id: z.string().describe('Nomad node ID'),
  name: z.string().describe('Nomad node name'),
  status: z.string().describe('Node status (ready, down, ...)'),
  schedulingEligibility: z.string().describe('Scheduling eligibility (eligible, ineligible)'),
  datacenter: z.string().nullable().describe('Node datacenter, null if unavailable'),
  nodePool: z.string().nullable().describe('Node pool, null if unavailable'),
  address: z.string().nullable().describe('Node address (IP on list reads, HTTP address on detail reads)'),
  version: z.string().nullable().describe('Nomad agent version, null if unavailable'),
  drivers: z.record(NomadNodeDriverStatusSchema).describe('Driver name → detected/healthy summary'),
  meta: z
    .record(z.string())
    .nullable()
    .describe('Node Meta; populated only on nodeId detail reads (list stubs omit it), null otherwise'),
});
export type NomadNode = z.infer<typeof NomadNodeSchema>;

export const NomadNodesResultSchema = z.object({
  status: NomadStepStatusSchema.describe('Outcome of the Nomad nodes read'),
  error: z.string().nullable().optional().describe('Error message if the read failed'),
  nodes: z.array(NomadNodeSchema).describe('Nodes (single element when nodeId was given), empty on error'),
});
export type NomadNodesResult = z.infer<typeof NomadNodesResultSchema>;

export const NomadStartupStageSchema = z.enum([
  'submitted',
  'scheduling',
  'placed',
  'starting',
  'running',
  'completed',
  'failed',
  'timed_out',
]);
export type NomadStartupStage = z.infer<typeof NomadStartupStageSchema>;

export const NomadStartupTaskStatusSchema = z.object({
  task: z.string().describe('Name of the Nomad task'),
  taskGroup: z.string().describe('Name of the Nomad task group'),
  allocId: z.string().describe('Allocation ID'),
  state: z.string().describe('Raw Nomad task state'),
  startedAt: z.string().nullable().describe('ISO 8601 start time, null if not started'),
  failed: z.boolean().describe('True if the task has Failed: true'),
  failureReason: z.string().nullable().optional().describe('Failing event DisplayMessage, if any'),
  detail: z.string().nullable().optional().describe('Most recent task event message, if any'),
});
export type NomadStartupTaskStatus = z.infer<typeof NomadStartupTaskStatusSchema>;

export const NomadStartupStatusSchema = z.object({
  stage: NomadStartupStageSchema.describe('Current lifecycle stage of job startup'),
  done: z.boolean().describe('True once polling has reached a terminal verdict'),
  ok: z.boolean().nullable().describe('True if started cleanly, false if failed, null while in progress'),
  tasks: z.array(NomadStartupTaskStatusSchema).describe('Per-task status snapshot'),
  failures: z.array(z.string()).describe('Human-readable failure reasons'),
  softTimeoutReached: z.boolean().describe('True once the soft timeout has elapsed without a terminal verdict'),
  message: z.string().nullable().optional().describe('Optional status note'),
});
export type NomadStartupStatus = z.infer<typeof NomadStartupStatusSchema>;

/** Variable values for Nomad parse (serialized as JSON for the Variables field). */
export const NomadVariablesSchema = z.record(z.union([z.string(), z.number(), z.boolean()]));
export type NomadVariables = z.infer<typeof NomadVariablesSchema>;

/** Shared body for validate / plan / submit: parsed job, inline HCL, or shipped jobspec id. */
export const NomadJobRequestSchema = z
  .object({
    jobspecId: z
      .enum(SHIPPED_JOBSPEC_IDS)
      .optional()
      .describe('Shipped jobspec id. Used when job and jobHCL are omitted (defaults to bridge-services).'),
    jobHCL: z.string().min(1).optional().describe('Inline Nomad job HCL. Takes precedence over jobspecId.'),
    job: z.record(z.unknown()).optional().describe('Already-parsed Nomad Job JSON; skips parse when set.'),
    source: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Submit only: original HCL stored on the Nomad job Submission when job is pre-parsed ' +
          '(defaults to the HCL parsed by this request). Lets the Nomad UI show the spec and keep variables on edit.',
      ),
    variables: NomadVariablesSchema.optional().describe('Values for Nomad parse Variables (JSON-encoded).'),
    namespace: z.string().min(1).optional().describe('Nomad namespace override for this request.'),
    diff: z.boolean().optional().describe('Plan only: request a Diff object (default true).'),
  })
  .describe('Job input for validate / plan / submit.');

export type NomadJobRequest = z.infer<typeof NomadJobRequestSchema>;

export const NomadStatusQuerySchema = z.object({
  jobId: z.string().min(1).describe('Registered Nomad job ID to poll'),
  submittedAt: z
    .string()
    .datetime()
    .optional()
    .describe('ISO 8601 submit time; used to derive elapsedMs when elapsedMs is omitted'),
  elapsedMs: z.coerce
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Elapsed ms since submit (overrides submittedAt)'),
  softTimeoutMs: z.coerce.number().int().positive().optional().describe('Soft timeout override in ms'),
  hardTimeoutMs: z.coerce.number().int().positive().optional().describe('Hard timeout override in ms'),
  oneShot: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true')
    .describe('When true, all-running is not terminal; wait for complete'),
  namespace: z.string().min(1).optional().describe('Nomad namespace override'),
});
export type NomadStatusQuery = z.infer<typeof NomadStatusQuerySchema>;
